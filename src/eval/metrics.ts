// metrics.json and the results table of a night, from the files it left. SPEC.md section 23.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { WorkQueueItem } from "@future-agi/omega-core/harness-os-process-queue";
import { readWriterRecord } from "../agents/ladder.ts";
import { SLEEP_GAP_MS } from "../awake.ts";
import type { Scores } from "../jobs/mutateUnit.ts";
import { moneySpent, readJson, writeJson } from "../night.ts";
import { readQueueItems, unitOf } from "../queue.ts";
import { readEvidence } from "../tools/probe.ts";
import type { Score } from "../tools/stryker.ts";
import type { AblationResult } from "./ablation.ts";
import type { FlakeResult } from "./flakeSweep.ts";

export const RESUMED = /^picked up again from (step \d of \d \(\w+\) for .*)$/;

export interface Rate {
  /** Mutants a writer was given. */
  tried: number;
  /** Of those, killed on the first attempt. */
  killed: number;
  /** Null when none was tried. */
  rate: number | null;
}

export interface Metrics {
  /** Surviving mutants the night set out to kill: its kill-mutant jobs. */
  survivors: number;
  killed: number;
  equivalent: { withEvidence: number; withoutEvidence: number };
  dead: number;
  notFinished: number;
  firstAttempt: { overall: Rate; byWriter: Record<string, Rate>; withWitness: Rate; withoutWitness: Rate };
  /** Time a lease was held on a killed mutant, over all its attempts, sleep left out. */
  medianMinutesPerKill: number | null;
  /** An estimate: what counted against the budget plus what Tirion's subscription covered. */
  usd: { total: number; perKill: number | null };
  /** Percentages. `after` is absent until a unit with kills is rescored. */
  score: { units: Record<string, { before: number; after?: number }>; overall: { before: number; after: number } | null };
  restarts: { time: string; resumed: string[] }[];
  /** Null until the flake sweep has run. */
  flaky: FlakeResult | null;
}

interface Event {
  time: string;
  message: string;
  detail?: { key?: string; writer?: string };
  /** Kept out of the readable log. */
  note?: boolean;
}

function jsonLines<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as T];
      } catch {
        return []; // Torn, or still being written.
      }
    });
}

/** The score of several units together. */
export function combined(scores: Score[]): number {
  const total = scores.reduce((sum, s) => sum + s.total, 0);
  return total === 0 ? 0 : (100 * scores.reduce((sum, s) => sum + s.killed + s.timeout, 0)) / total;
}

/** A leased job's lease is renewed every 10 s, so longer gaps are not time worked. */
function leaseTimes(nightDir: string): Map<string, number> {
  const times = new Map<string, number>();
  if (!existsSync(nightDir)) return times;
  type QueueEvent = { type: string; at: number; leaseId?: string; item?: { idempotencyKey?: string; leaseId?: string } };
  for (const name of readdirSync(nightDir).filter((file) => /^queue(-w\d+)?\.jsonl$/.test(file))) {
    const seen = new Map<string, number>();
    for (const event of jsonLines<QueueEvent>(path.join(nightDir, name))) {
      const lease = event.leaseId ?? event.item?.leaseId;
      const key = event.item?.idempotencyKey;
      // An expiry is found long after the process that held the lease has gone.
      if (lease === undefined || key === undefined || event.type === "expired") continue;
      const gap = event.at - (seen.get(lease) ?? event.at);
      seen.set(lease, event.at);
      if (gap <= SLEEP_GAP_MS) times.set(key, (times.get(key) ?? 0) + gap);
    }
  }
  return times;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
}

function restartsOf(events: Event[]): Metrics["restarts"] {
  const restarts: Metrics["restarts"] = [];
  for (const { time, message, note } of events) {
    if (note) continue;
    if (message.startsWith("restart: ")) restarts.push({ time, resumed: [] });
    const resumed = RESUMED.exec(message)?.[1];
    if (resumed) restarts.at(-1)?.resumed.push(resumed);
  }
  return restarts;
}

function scoresOf(nightDir: string, killedUnits: Set<string>): Metrics["score"] {
  const scores = readJson<Scores>(path.join(nightDir, "scores.json")) ?? {};
  const units: Metrics["score"]["units"] = {};
  const measured: { before: Score; after: Score }[] = [];
  for (const [name, { baseline, after }] of Object.entries(scores)) {
    // A unit that got no test has the score it started with.
    const now = killedUnits.has(name) ? after : baseline;
    units[name] = { before: baseline.score, ...(now && { after: now.score }) };
    if (now) measured.push({ before: baseline, after: now });
  }
  const overall =
    measured.length === 0
      ? null
      : { before: combined(measured.map((m) => m.before)), after: combined(measured.map((m) => m.after)) };
  return { units, overall };
}

export function computeMetrics(nightDir: string): Metrics {
  const items = readQueueItems(nightDir).filter((item) => item.kind === "kill-mutant");
  const events = jsonLines<Event>(path.join(nightDir, "events.jsonl")).filter((e) => typeof e?.message === "string");
  const firstWriters = new Map<string, string>();
  for (const { message, detail } of events) {
    if (message.startsWith("attempt 1 for ") && detail?.key && detail.writer) firstWriters.set(detail.key, detail.writer);
  }
  const isKilled = (item: WorkQueueItem) => item.result?.verdict === "killed";
  const isDead = (item: WorkQueueItem) => item.state === "dead" || item.state === "failed";
  const killed = items.filter(isKilled);
  const equivalent = items.filter((item) => item.result?.verdict === "equivalent");
  const withEvidence = equivalent.filter((item) => readEvidence(nightDir, item.idempotencyKey).cases).length;

  // A mutant an earlier test already killed was given to no writer.
  const tried = items.filter(
    (item) => !item.result?.by && (isKilled(item) || (item.result?.verdict !== "equivalent" && isDead(item)) || item.attempts > 0),
  );
  const rate = (chosen: WorkQueueItem[]): Rate => {
    const first = chosen.filter((item) => isKilled(item) && item.attempts === 0).length;
    return { tried: chosen.length, killed: first, rate: chosen.length === 0 ? null : first / chosen.length };
  };
  const writerOf = (item: WorkQueueItem) =>
    firstWriters.get(item.idempotencyKey) ??
    ((item.attempts === 0 && readWriterRecord(nightDir, item.idempotencyKey).writer) || "unknown");
  const writers = [...new Set(tried.map(writerOf))].sort((a, b) => a.localeCompare(b));
  const witnessed = (item: WorkQueueItem) => readEvidence(nightDir, item.idempotencyKey).witness !== undefined;

  const times = leaseTimes(nightDir);
  const minutes = killed.flatMap((item) => {
    const time = times.get(item.idempotencyKey);
    return time === undefined ? [] : [time / 60_000];
  });
  const covered = items.reduce((sum, item) => sum + (readWriterRecord(nightDir, item.idempotencyKey).coveredUsd ?? 0), 0);
  const total = moneySpent(nightDir) + covered;

  return {
    survivors: items.length,
    killed: killed.length,
    equivalent: { withEvidence, withoutEvidence: equivalent.length - withEvidence },
    dead: items.filter(isDead).length,
    notFinished: items.filter((item) => item.state === "queued" || item.state === "leased").length,
    firstAttempt: {
      overall: rate(tried),
      byWriter: Object.fromEntries(writers.map((w) => [w, rate(tried.filter((item) => writerOf(item) === w))])),
      withWitness: rate(tried.filter(witnessed)),
      withoutWitness: rate(tried.filter((item) => !witnessed(item))),
    },
    medianMinutesPerKill: median(minutes),
    usd: { total, perKill: killed.length === 0 ? null : total / killed.length },
    score: scoresOf(nightDir, new Set(killed.map((item) => unitOf(item).name))),
    restarts: restartsOf(events),
    flaky: readJson<FlakeResult>(path.join(nightDir, "flake.json")) ?? null,
  };
}

const percent = (value: number | undefined) => (value === undefined ? "not measured" : `${value.toFixed(1)}%`);
export const rateText = ({ tried, killed, rate }: Rate) =>
  rate === null ? "none tried" : `${(100 * rate).toFixed(1)}% (${killed} of ${tried})`;

export function flakyLines(flaky: FlakeResult | null): string[] {
  return (flaky?.flaky ?? []).map(({ file, test, env, failures, runs }) => {
    const under = Object.entries(env).map(([name, value]) => `${name}=${value}`);
    const where = under.length > 0 ? ` under ${under.join(" ")}` : "";
    return `${file}: ${test ?? "(which test is not known)"} failed ${failures} of ${runs} runs${where}`;
  });
}

/** The numbers as label and value, for the results table and the morning report. */
export function metricRows(metrics: Metrics): [string, string][] {
  const { equivalent, firstAttempt, medianMinutesPerKill, usd, flaky } = metrics;
  return [
    ["Survivors at the start", String(metrics.survivors)],
    ["Killed", String(metrics.killed)],
    ["Equivalent, with probe evidence", String(equivalent.withEvidence)],
    ["Equivalent, without probe evidence", String(equivalent.withoutEvidence)],
    ["Dead", String(metrics.dead)],
    ["Not finished", String(metrics.notFinished)],
    ["First-attempt kill rate", rateText(firstAttempt.overall)],
    ...Object.entries(firstAttempt.byWriter).map(
      ([writer, rate]): [string, string] => [`First-attempt kill rate, writer ${writer}`, rateText(rate)],
    ),
    ["First-attempt kill rate, with a witness", rateText(firstAttempt.withWitness)],
    ["First-attempt kill rate, without a witness", rateText(firstAttempt.withoutWitness)],
    ["Median minutes per kill", medianMinutesPerKill === null ? "not measured" : medianMinutesPerKill.toFixed(1)],
    ["Dollars per kill (estimate)", usd.perKill === null ? "no kills" : `$${usd.perKill.toFixed(2)}`],
    ["Flaky tests", flaky === null ? "not checked (run eval)" : String(flaky.flaky.length)],
  ];
}

const cell = (text: string) => text.replace(/\s+/g, " ").replaceAll("<", "&amp;lt;").replaceAll("|", "\\|");
const table = (head: string[], rows: string[][]) =>
  [head, head.map(() => "---"), ...rows].map((row) => `| ${row.map(cell).join(" | ")} |`).join("\n");

function metricsSection(metrics: Metrics, level: string): string[] {
  const { units, overall } = metrics.score;
  const scores = Object.entries(units).map(([name, s]) => [name, percent(s.before), percent(s.after)]);
  if (overall) scores.push(["overall", percent(overall.before), percent(overall.after)]);
  const restarts = metrics.restarts.map((r) => [r.time, r.resumed.join("; ") || "no step to resume"]);
  const flaky = flakyLines(metrics.flaky);
  return [
    table(["Metric", "Value"], metricRows(metrics)),
    `${level} Mutation score`,
    scores.length > 0 ? table(["Unit", "Before", "After"], scores) : "Not measured.",
    `${level} Restarts`,
    restarts.length > 0 ? table(["Time", "Resumed from"], restarts) : "None.",
    ...(flaky.length > 0 ? [`${level} Flaky tests`, flaky.map((line) => `- ${cell(line)}`).join("\n")] : []),
  ];
}

function ablationSection({ seed, sample, runs, summary, stopped }: AblationResult): string[] {
  const arm = (name: string, s: AblationResult["summary"]["withWitness"]) => [
    name,
    String(s.mutants),
    String(s.killed),
    String(s.equivalent),
    String(s.dead),
    s.mutants === 0 ? "none run" : `${((100 * s.killed) / s.mutants).toFixed(1)}%`,
    rateText(s.firstAttempt),
    s.meanAttempts === null ? "none run" : s.meanAttempts.toFixed(2),
  ];
  const outcome = (o: { verdict: string; attempts: number }) => `${o.verdict} after ${o.attempts}`;
  return [
    "## Ablation: witness search on and off",
    `${runs.length} of ${sample} sampled mutant(s) ran both ways, seed ${seed}.${stopped ? ` Stopped early: ${cell(stopped)}.` : ""}`,
    table(
      ["Arm", "Mutants", "Killed", "Equivalent", "Dead", "Kill rate", "First attempt", "Mean attempts"],
      [arm("with witness", summary.withWitness), arm("without witness", summary.withoutWitness)],
    ),
    table(
      ["Mutant", "With witness", "Without"],
      runs.map((run) => [run.label, outcome(run.withWitness), outcome(run.withoutWitness)]),
    ),
  ];
}

/** A night's folder and, in a fleet, the target it is of. */
export interface EvalFolder {
  name?: string;
  dir: string;
}

function writeText(file: string, text: string): void {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

/** Writes metrics.json and results.md in the night's folder, with the ablation if one has run. */
export function writeResults(nightDir: string, folders: EvalFolder[]): { metrics: string; results: string } {
  const files = { metrics: path.join(nightDir, "metrics.json"), results: path.join(nightDir, "results.md") };
  const all = folders.map((folder) => ({ ...folder, metrics: computeMetrics(folder.dir) }));
  const fleet = all.some((folder) => folder.name !== undefined);
  writeJson(
    files.metrics,
    fleet ? { targets: Object.fromEntries(all.map((f) => [f.name, f.metrics])) } : all[0]!.metrics,
  );
  const ablation = readJson<AblationResult>(path.join(nightDir, "ablation.json"));
  const parts = [
    `# Results: night ${path.basename(nightDir)}`,
    ...all.flatMap((f) => [...(fleet ? [`## ${f.name}`] : []), ...metricsSection(f.metrics, fleet ? "###" : "##")]),
    ...(ablation ? ablationSection(ablation) : []),
  ];
  writeText(files.results, `${parts.join("\n\n")}\n`);
  return files;
}
