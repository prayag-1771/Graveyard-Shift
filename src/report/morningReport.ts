// morning-report.md and morning-report.html, built from the night's files. SPEC.md section 13.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { WorkQueueItem } from "@future-agi/omega-core/harness-os-process-queue";
import { readWriterRecord } from "../agents/ladder.ts";
import { combined, computeMetrics, flakyLines, metricRows, RESUMED } from "../eval/metrics.ts";
import { leaseGaps, mergeSleeps, type Sleep } from "../awake.ts";
import { readModelUse } from "../agents/quota.ts";
import { secretValues, type LoadedConfig } from "../config.ts";
import { DISK_LOW } from "../disk.ts";
import { readEvidence } from "../tools/probe.ts";
import { MERGE_FAILED } from "../workers.ts";
import { graveyardPath, keyHash, STEPS } from "../jobs/killMutant.ts";
import type { Scores } from "../jobs/mutateUnit.ts";
import { formatTime } from "../log.ts";
import { moneySpent, readJson } from "../night.ts";
import { jobLabel, mutantOf, readQueueItems, unitOf } from "../queue.ts";
import type { FileMeasures } from "../tools/sonar.ts";
import { commandLine, type Score } from "../tools/stryker.ts";

/** A unit this many dead or equivalent mutants, above the complexity threshold, is hard to test. */
export const MANY_UNKILLED = 3;
const ERROR_CHARS = 300;

/** What step 4 of the night found out; kept in outcome.json. */
export interface Outcome {
  pr?: { number: number; url: string; draft: boolean };
  gate: { status: "PASSED" | "FAILED" | "NOT CHECKED"; detail: string };
}

type Block =
  | { kind: "text"; text: string }
  | { kind: "heading"; text: string; level?: 3 }
  | { kind: "list"; items: string[] }
  | { kind: "table"; head: string[]; rows: string[][] }
  | { kind: "code"; lines: string[] };

interface Event {
  time: string;
  agent: string;
  message: string;
  /** Written for the dashboard only. */
  note?: boolean;
  detail?: { event?: string; from?: number; to?: number };
}

/** A kill can leave a torn last line. */
function readEvents(nightDir: string): Event[] {
  const file = path.join(nightDir, "events.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Event];
      } catch {
        return [];
      }
    });
}

function dateTime(time: number): string {
  const date = new Date(time);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${formatTime(date)}`;
}

/** The sleeps the night's timer logged and those the queue files show. */
function sleepsOf(nightDir: string, events: Event[]): Sleep[] {
  const restarts = events.filter((event) => event.message.startsWith("restart: ")).map((event) => Date.parse(event.time));
  const logged = events.flatMap(({ detail }) =>
    detail?.event === "slept" ? [{ from: detail.from!, to: detail.to! }] : [],
  );
  return mergeSleeps([...logged, ...leaseGaps(nightDir, restarts)]);
}

function sleptLine({ from, to }: Sleep): string {
  const minutes = Math.floor((to - from) / 60_000);
  const hours = Math.floor(minutes / 60);
  const length = `${hours > 0 ? `${hours} h ` : ""}${minutes % 60} min`;
  return `Slept: ${formatTime(new Date(from))} to ${formatTime(new Date(to))} (${length})`;
}

/** Start, end, time actually running and each restart with the steps it resumed from. */
function timeline(events: Event[], sleeps: Sleep[]) {
  // The report's own events are left out, so that rebuilding it later gives the same times.
  // Nor does the line a process logs before it knows it is a restart: it would count the downtime.
  const work = events.filter((event) => !event.note && event.agent !== "report" && !event.message.startsWith("tracing to "));
  const restarts: { at: number; resumed: Set<string> }[] = [];
  let worked = 0;
  /** The time of a stretch the process was up, without what the machine slept of it. */
  const awake = (from: number, to: number) =>
    sleeps.reduce((left, sleep) => left - Math.max(0, Math.min(to, sleep.to) - Math.max(from, sleep.from)), to - from);
  let segmentStart = Date.parse(work[0]?.time ?? "");
  let previous = segmentStart;
  for (const event of work) {
    const at = Date.parse(event.time);
    if (event.message.startsWith("restart: ")) {
      // The time the process was down is not time worked.
      worked += awake(segmentStart, previous);
      segmentStart = at;
      restarts.push({ at, resumed: new Set() });
    }
    const resumed = RESUMED.exec(event.message)?.[1];
    // A job logged again at the same step is the same job; a set keeps the order they first resumed.
    if (resumed) restarts.at(-1)?.resumed.add(resumed.replace(/^(step \d+ of \d+) \((\w+)\) for (.*)$/, "$3 ($1, $2)"));
    previous = at;
  }
  if (work.length === 0) return undefined;
  worked += awake(segmentStart, previous);
  return { start: Date.parse(work[0]!.time), end: previous, worked, restarts };
}

const percent = (score: Score | undefined) => (score ? `${score.score.toFixed(1)}%` : "not measured");

const shorten = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > ERROR_CHARS ? `${line.slice(0, ERROR_CHARS)}...` : line;
};

/** How many restart or part-way jobs are named before they are only counted. */
const NAMED_RESUMED = 3;
const NAMED_UNFINISHED = 5;

function restartLine({ at, resumed }: { at: number; resumed: Set<string> }): string {
  const start = `Restarted at ${dateTime(at)}: `;
  if (resumed.size === 0) return `${start}no step to resume`;
  const named = [...resumed].slice(0, NAMED_RESUMED).join("; ");
  const more = resumed.size > NAMED_RESUMED ? `; and ${resumed.size - NAMED_RESUMED} more` : "";
  return `${start}resumed ${resumed.size} job(s) from their last saved step: ${named}${more}`;
}

/** Mutants with a checkpoint, stopped part way through: each named, or counted by unit when many. */
function unfinishedLines(nightDir: string, items: readonly WorkQueueItem[]): string[] {
  const dir = path.join(nightDir, "checkpoints");
  if (!existsSync(dir)) return [];
  const byHash = new Map(items.map((item) => [keyHash(item.idempotencyKey), item]));
  const stopped = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => ({ name, item: byHash.get(name.slice(0, -".json".length)) }));
  if (stopped.length > NAMED_UNFINISHED) {
    const units = new Map<string, number>();
    for (const { item } of stopped) {
      const unit = item ? unitOf(item).name : "unknown unit";
      units.set(unit, (units.get(unit) ?? 0) + 1);
    }
    const counts = [...units]
      .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
      .map(([unit, count]) => `${unit} ${count}`);
    return [`Stopped part way, saved for the next night: ${stopped.length} mutant(s): ${counts.join(", ")}`];
  }
  return stopped.map(({ name, item }) => {
    const next = readJson<{ nextNodeIds: string[] }>(path.join(dir, name))?.nextNodeIds[0] ?? "";
    const step = STEPS.indexOf(next as (typeof STEPS)[number]);
    const where = step >= 0 ? ` (next: step ${step + 1}, ${next})` : "";
    return `Stopped part way: ${item ? jobLabel(item) : name}${where}`;
  });
}

/** Kills and cost per writer. A mutant's whole cost goes to the last writer that tried it. */
function writerLines(nightDir: string, kills: readonly WorkQueueItem[]): string[] {
  const writers = new Map<string, { killed: number; costUsd: number }>();
  for (const item of kills) {
    const { writer, costUsd } = readWriterRecord(nightDir, item.idempotencyKey);
    if (!writer) continue;
    const total = writers.get(writer) ?? { killed: 0, costUsd: 0 };
    total.killed += item.result?.verdict === "killed" ? 1 : 0;
    total.costUsd += costUsd;
    writers.set(writer, total);
  }
  return [...writers].map(([writer, t]) => `Writer ${writer}: ${t.killed} killed, $${t.costUsd.toFixed(2)}`);
}

function coveredLines(nightDir: string, kills: readonly WorkQueueItem[]): string[] {
  const covered = kills.reduce((sum, item) => sum + (readWriterRecord(nightDir, item.idempotencyKey).coveredUsd ?? 0), 0);
  return covered > 0 ? [`Tirion (estimate, covered by subscription): $${covered.toFixed(2)}`] : [];
}

function modelLines(nightDir: string): string[] {
  return [...readModelUse(nightDir)].map(([model, { calls, usedUp }]) => {
    const out = usedUp
      ? `, used up its ${model === "tirion" ? "allowance" : "daily quota"} at ${formatTime(new Date(usedUp.at))} until ${formatTime(new Date(usedUp.until))}`
      : "";
    return `Model ${model}: ${calls} call(s)${out}`;
  });
}

function blocks(nightDir: string, config: LoadedConfig, night: string): Block[] {
  const items = readQueueItems(nightDir);
  const scores = readJson<Scores>(path.join(nightDir, "scores.json")) ?? {};
  const outcome = readJson<Outcome>(path.join(nightDir, "outcome.json"));
  const measures = readJson<Record<string, FileMeasures>>(path.join(nightDir, "sonar.json"));

  const kills = items.filter((item) => item.kind === "kill-mutant");
  const killed = kills.filter((item) => item.result?.verdict === "killed");
  const equivalent = kills.filter((item) => item.result?.verdict === "equivalent");
  const dead = items.filter((item) => item.state === "dead" || item.state === "failed");
  const killedUnits = [...new Set(killed.map((item) => unitOf(item).name))];
  // A rescore runs Stryker too, so a unit that only retried mutants and killed one is included.
  const scanned = [
    ...new Set(
      items
        .filter((item) => (item.kind === "mutate-unit" || item.kind === "rescore-unit") && item.state === "done")
        .map((item) => unitOf(item).name),
    ),
  ];
  // A unit that got no test has the score it started with.
  const after = (name: string) => (killedUnits.includes(name) ? scores[name]?.after : scores[name]?.baseline);
  const measured = scanned.filter((name) => scores[name] && after(name));
  const overall =
    measured.length === 0
      ? "not measured"
      : `${combined(measured.map((n) => scores[n]!.baseline)).toFixed(1)}% -> ${combined(measured.map((n) => after(n)!)).toFixed(1)}%`;
  const tests = new Set(killed.flatMap((item) => (item.result!.commit ? [item.result!.commit] : []))).size;
  const pr = outcome?.pr;

  const result: Block[] = [
    { kind: "text", text: killed.length > 0 ? "Your tests got stronger overnight." : "No tests were added tonight." },
    {
      kind: "list",
      items: [
        `Mutation score (units scanned tonight): ${overall}`,
        `Mutants killed: ${killed.length}`,
        `Tests added: ${tests}`,
        `Pull request: ${pr ? `${pr.url} (${pr.draft ? "draft" : "ready for review"})` : "none"}`,
        `Quality gate: ${outcome ? `${outcome.gate.status}${outcome.gate.detail && ` - ${outcome.gate.detail}`}` : "NOT CHECKED"}`,
      ],
    },
  ];
  if (scanned.length > 0) {
    result.push({
      kind: "table",
      head: ["Unit", "Score before", "Score after"],
      rows: scanned.map((name) => [name, percent(scores[name]?.baseline), percent(after(name))]),
    });
  }

  result.push({ kind: "heading", text: "What I did" });
  const events = readEvents(nightDir);
  const sleeps = sleepsOf(nightDir, events);
  const time = timeline(events, sleeps);
  const done = (kind: string) => items.filter((item) => item.kind === kind && item.state === "done").length;
  const waiting = items.filter((item) => item.state === "queued" || item.state === "leased").length;
  result.push({
    kind: "list",
    items: [
      `Start: ${time ? dateTime(time.start) : "unknown"}`,
      `End: ${time ? dateTime(time.end) : "unknown"}`,
      `Hours worked: ${((time?.worked ?? 0) / 3_600_000).toFixed(1)}`,
      ...sleeps.map(sleptLine),
      `Restarts: ${time?.restarts.length ?? 0}`,
      ...(time?.restarts ?? []).map(restartLine),
      `Units mutated: ${done("mutate-unit")}; units rescored: ${done("rescore-unit")}`,
      `Mutant jobs: ${killed.length} killed, ${equivalent.length} equivalent, ` +
        `${dead.filter((item) => item.kind === "kill-mutant").length} dead, ` +
        `${kills.filter((item) => item.state === "queued" || item.state === "leased").length} not finished`,
      `All jobs: ${items.filter((item) => item.state === "done").length} done, ${dead.length} dead, ${waiting} not finished`,
      `Model spend: $${moneySpent(nightDir).toFixed(2)} of $${config.budgetUsd.toFixed(2)} ` +
        "(counted against the budget: models with a price, and Tirion's estimate beyond its subscription)",
      ...coveredLines(nightDir, kills),
      ...writerLines(nightDir, kills),
      ...modelLines(nightDir),
      ...unfinishedLines(nightDir, items),
    ],
  });

  result.push({ kind: "heading", text: "Bugs your tests now catch" });
  if (killed.length === 0) result.push({ kind: "text", text: "None tonight." });
  for (const name of killedUnits) {
    const rows = killed
      .filter((item) => unitOf(item).name === name)
      .sort((a, b) => mutantOf(a).location.start.line - mutantOf(b).location.start.line)
      .map((item) => [
        `${mutantOf(item).location.start.line}:${mutantOf(item).location.start.column}`,
        mutantOf(item).mutatorName,
        String(item.result!.bug ?? `see commit ${item.result!.commit}`),
        String(item.result!.testName ?? ""),
      ]);
    result.push({ kind: "text", text: name }, { kind: "table", head: ["Line", "Mutator", "Bug", "Test"], rows });
  }

  result.push({ kind: "heading", text: "Needs you" });
  const needs: Block[] = [];
  if (equivalent.length > 0) {
    needs.push(
      { kind: "text", text: "Equivalent mutants (no test can tell them apart)" },
      {
        kind: "list",
        items: equivalent.map((item) => {
          const { cases } = readEvidence(nightDir, item.idempotencyKey);
          const evidence = cases ? ` (${cases} probe cases found no difference)` : "";
          return `${jobLabel(item)}: ${item.result!.reason}${evidence}`;
        }),
      },
    );
  }
  const metrics = computeMetrics(nightDir);
  const flaky = flakyLines(metrics.flaky);
  if (flaky.length > 0) {
    needs.push({ kind: "text", text: "Flaky tests (they do not always pass)" }, { kind: "list", items: flaky });
  }
  if (dead.length > 0) {
    needs.push(
      { kind: "text", text: "Dead jobs (gave up)" },
      { kind: "list", items: dead.map((item) => `${jobLabel(item)}: ${shorten(item.lastError ?? "no error recorded")}`) },
    );
  }
  // A restart tries the merge again and logs it again: one line per message is enough.
  const unmerged = [...new Set(readEvents(nightDir).map((event) => event.message).filter((m) => m.startsWith(MERGE_FAILED)))];
  if (unmerged.length > 0) {
    needs.push({ kind: "text", text: "Worker branches not merged (their tests are not in the pull request)" });
    needs.push({ kind: "list", items: unmerged });
  }
  const lowDisk = readEvents(nightDir).findLast((event) => event.message.startsWith(DISK_LOW));
  if (lowDisk) {
    needs.push({ kind: "text", text: "Disk space (free some before the next night)" }, { kind: "list", items: [lowDisk.message] });
  }
  const threshold = config.sonar?.complexityThreshold ?? 25;
  const hard = config.units.flatMap((unit) => {
    const complexity = measures?.[unit.source]?.complexity ?? 0;
    const unkilled = [...equivalent, ...dead.filter((item) => item.kind === "kill-mutant")].filter(
      (item) => unitOf(item).name === unit.name,
    ).length;
    return complexity > threshold && unkilled >= MANY_UNKILLED
      ? [`${unit.name}: cognitive complexity ${complexity}, ${unkilled} dead or equivalent mutants`]
      : [];
  });
  if (hard.length > 0) {
    needs.push({ kind: "text", text: "Hard to test, consider refactoring" }, { kind: "list", items: hard });
  }
  result.push(...(needs.length > 0 ? needs : [{ kind: "text", text: "Nothing." } as const]));

  result.push(
    { kind: "heading", text: "Metrics" },
    { kind: "table", head: ["Metric", "Value"], rows: metricRows(metrics) },
  );

  result.push({ kind: "heading", text: "How to check" });
  const graveyardFiles = config.units
    .filter((unit) => killedUnits.includes(unit.name))
    .map((unit) => graveyardPath(config.target.graveyardFile, unit));
  result.push({
    kind: "code",
    lines: [
      `git checkout ${config.target.nightBranchPrefix}${night}`,
      ...(graveyardFiles.length > 0 ? [commandLine(config.target.testCommand, graveyardFiles)] : []),
    ],
  });
  return result;
}

const escapeHtml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** One line of text that cannot turn into HTML or break a table. */
const escapeMarkdown = (text: string) =>
  text.replace(/\s+/g, " ").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll("|", "\\|");

function toMarkdown(title: string, content: Block[]): string {
  const parts = content.map((block) => {
    switch (block.kind) {
      case "heading":
        return `${"#".repeat(block.level ?? 2)} ${block.text}`;
      case "text":
        return escapeMarkdown(block.text);
      case "list":
        return block.items.map((item) => `- ${escapeMarkdown(item)}`).join("\n");
      case "table": {
        const row = (cells: string[]) => `| ${cells.map(escapeMarkdown).join(" | ")} |`;
        return [row(block.head), row(block.head.map(() => "---")), ...block.rows.map(row)].join("\n");
      }
      case "code":
        return ["```", ...block.lines, "```"].join("\n");
    }
  });
  return `${[`# ${title}`, ...parts].join("\n\n")}\n`;
}

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;margin:0 auto;max-width:46rem;padding:1rem;color:#1c1c1c;background:#fff}
h1{font-size:1.4rem}h2{font-size:1.15rem;border-bottom:1px solid #ddd;margin-top:2rem}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ddd;padding:.3rem .5rem;text-align:left;vertical-align:top}
li,td{overflow-wrap:anywhere}pre{background:#f4f4f4;padding:.6rem;overflow-x:auto}
@media(prefers-color-scheme:dark){body{color:#e6e6e6;background:#151515}pre{background:#222}th,td,h2{border-color:#444}a{color:#8ab4f8}}`;

function toHtml(title: string, content: Block[]): string {
  const inline = (text: string) =>
    escapeHtml(text).replace(/https:\/\/[^\s<>()&]+/g, (url) => `<a href="${url}">${url}</a>`);
  const cells = (tag: string, row: string[]) => `<tr>${row.map((c) => `<${tag}>${inline(c)}</${tag}>`).join("")}</tr>`;
  const parts = content.map((block) => {
    switch (block.kind) {
      case "heading":
        return `<h${block.level ?? 2}>${escapeHtml(block.text)}</h${block.level ?? 2}>`;
      case "text":
        return `<p>${inline(block.text)}</p>`;
      case "list":
        return `<ul>${block.items.map((item) => `<li>${inline(item)}</li>`).join("")}</ul>`;
      case "table":
        return `<div class="scroll"><table>${cells("th", block.head)}${block.rows.map((row) => cells("td", row)).join("")}</table></div>`;
      case "code":
        return `<pre><code>${escapeHtml(block.lines.join("\n"))}</code></pre>`;
    }
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
${parts.join("\n")}
</body>
</html>
`;
}

function writeText(file: string, text: string): void {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

/** Writes both reports and returns their paths. The files are kept in git, so secrets are removed. */
export function writeMorningReport(nightDir: string, config: LoadedConfig): { markdown: string; html: string } {
  const night = path.basename(nightDir);
  return writeReport(nightDir, config, night, blocks(nightDir, config, night));
}

/** One target of a fleet's report: its folder, its config, and why it has nothing if it has not. */
export interface FleetSection {
  name: string;
  dir: string;
  config: LoadedConfig;
  problem?: string;
}

/** One report for the night: a fleet summary, then a section per target. */
export function writeFleetReport(
  nightDir: string,
  config: LoadedConfig,
  sections: FleetSection[],
): { markdown: string; html: string } {
  const night = path.basename(nightDir);
  const ran = sections.map((section) => ({ ...section, ran: existsSync(path.join(section.dir, "queue.jsonl")) }));
  const rows = ran.map((section) => {
    if (!section.ran) return { name: section.name, killed: 0, tests: 0, spent: 0, cells: ["not run", "", ""] };
    const items = readQueueItems(section.dir);
    const killed = items.filter((item) => item.kind === "kill-mutant" && item.result?.verdict === "killed");
    const outcome = readJson<Outcome>(path.join(section.dir, "outcome.json"));
    return {
      name: section.name,
      killed: killed.length,
      tests: new Set(killed.flatMap((item) => (item.result!.commit ? [item.result!.commit] : []))).size,
      spent: moneySpent(section.dir),
      cells: [
        section.problem ? "failed" : "ran",
        outcome?.pr?.url ?? "none",
        outcome?.gate.status ?? "NOT CHECKED",
      ],
    };
  });
  const total = (of: (row: (typeof rows)[number]) => number) => rows.reduce((sum, row) => sum + of(row), 0);
  const content: Block[] = [
    {
      kind: "text",
      text: total((row) => row.killed) > 0 ? "Your tests got stronger overnight." : "No tests were added tonight.",
    },
    { kind: "heading", text: "Fleet summary" },
    {
      kind: "list",
      items: [
        `Targets: ${sections.length}`,
        `Mutants killed: ${total((row) => row.killed)}`,
        `Tests added: ${total((row) => row.tests)}`,
        `Model spend: $${total((row) => row.spent).toFixed(2)} of $${config.budgetUsd.toFixed(2)}`,
      ],
    },
    {
      kind: "table",
      head: ["Target", "Run", "Killed", "Tests", "Pull request", "Quality gate"],
      rows: rows.map(({ name, killed, tests, cells: [state, pr, gate] }) => [
        name,
        state!,
        String(killed),
        String(tests),
        pr!,
        gate!,
      ]),
    },
  ];
  for (const section of ran) {
    content.push({ kind: "heading", text: section.name });
    if (section.problem) content.push({ kind: "text", text: `Problem: ${shorten(section.problem)}` });
    if (!section.ran) {
      if (!section.problem) content.push({ kind: "text", text: "Not run tonight." });
      continue;
    }
    for (const block of blocks(section.dir, section.config, night)) {
      content.push(block.kind === "heading" ? { ...block, level: 3 } : block);
    }
  }
  return writeReport(nightDir, config, night, content);
}

function writeReport(
  nightDir: string,
  config: LoadedConfig,
  night: string,
  content: Block[],
): { markdown: string; html: string } {
  const title = `Graveyard Shift: night of ${night}`;
  const redact = (text: string) =>
    secretValues(config.env).reduce((out, secret) => out.replaceAll(secret, "[redacted]"), text);
  const files = {
    markdown: path.join(nightDir, "morning-report.md"),
    html: path.join(nightDir, "morning-report.html"),
  };
  writeText(files.markdown, redact(toMarkdown(title, content)));
  writeText(files.html, redact(toHtml(title, content)));
  return files;
}
