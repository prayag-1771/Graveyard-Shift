// The supervisor of one night. See SPEC.md section 8.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { JsonObject, TraceSink } from "@future-agi/omega-core";
import type { LeasedWork, WorkQueue, WorkQueueItem } from "@future-agi/omega-core/harness-os-process-queue";
import { readWriterRecord } from "./agents/ladder.ts";
import { sleepMessage, watchSleep } from "./awake.ts";
import { DeferredError } from "./agents/rateLimit.ts";
import { DEFAULT_WORKERS, secretValues, selectUnits, type LoadedConfig, type UnitConfig } from "./config.ts";
import { checkDisk, DiskError, fullMessage, lowMessage, type Statfs } from "./disk.ts";
import { createNightLog, formatTime, type NightLog } from "./log.ts";
import type { Scores } from "./jobs/mutateUnit.ts";
import {
  countJobs,
  enqueueKillMutant,
  enqueueMutateUnit,
  enqueueRescoreUnit,
  HEARTBEAT_MS,
  holderPid,
  JOB_KINDS,
  jobLabel,
  leaseNext,
  mutantOf,
  readQueueItems,
  startHeartbeat,
  unitOf,
  type JobKind,
  type ScanJob,
} from "./queue.ts";
import { unitHashes, type UnitHashes } from "./state/hashes.ts";
import { ledgerPath, openLedger, type Ledger, type MutantEntry, type UnitScan } from "./state/ledger.ts";
import { checkoutBranch, git, trailerValues } from "./tools/git.ts";
import { restoreLeftovers } from "./tools/mutantPatch.ts";
import { readEvidence } from "./tools/probe.ts";
import { createTracing } from "./tracing.ts";
import { prioritize, rankBySonar, SonarClient, type FileMeasures, type Priority } from "./tools/sonar.ts";
import { installStep, mutantKey, OwnTestsFailError, type Mutant, type Score } from "./engines/engine.ts";
import { engineFor } from "./engines/select.ts";
import { buildTestCommand } from "./tools/testRunner.ts";
import {
  MERGE_EVERY_MS,
  mergeWorkers,
  openQueues,
  recoverTarget,
  setupWorktrees,
  type NightQueues,
} from "./workers.ts";

export const WRAP_UP_MS = 45 * 60_000;
const RETRY_MS = 60_000;
const CLONE_TIMEOUT_MS = 10 * 60_000;
const RETRY_DEAD_AFTER_DAYS = 7;
const DAY_MS = 24 * 60 * 60_000;

export interface NightContext {
  config: LoadedConfig;
  night: string;
  nightDir: string;
  targetDir: string;
  queue: WorkQueue;
  log: NightLog;
  /** Records model spend against the night's budget. */
  spend(usd: number): void;
  budgetUsd: number;
  /** Aborted by Ctrl+C. */
  signal?: AbortSignal;
  /** For the SonarQube and GitHub APIs. */
  fetch?: typeof fetch;
  /** The night's clock; defaults to Date.now. */
  now?: () => number;
  /** Where every Omega runtime of the night records its trace. */
  trace?: TraceSink;
  /** What earlier nights found out. */
  ledger?: Ledger;
  /** The worker a kill-mutant job runs on; targetDir is then its worktree. */
  worker?: number;
  /** The branch the worker branches are merged into. */
  nightBranch?: string;
  /** Set when this is one target of a fleet, which writes one report for all. */
  fleet?: FleetPart;
}

/** What it returns is kept on the done job as its result. Throwing fails the attempt. */
export type JobHandler = ((item: WorkQueueItem, context: NightContext) => Promise<JsonObject | void>) & {
  /** Of the kill-mutant handler: when a writer is next free; a time that has passed means now. */
  writerFreeAt?: (context: NightContext) => number;
};
export type Handlers = Partial<Record<JobKind, JobHandler>>;

export interface NightOptions {
  config: LoadedConfig;
  handlers: Handlers;
  /** HH:MM; defaults to config.until. */
  until?: string;
  budgetUsd?: number;
  /** Use runs/<night> and its branch instead of today's date. */
  night?: string;
  /** Use state/<target>/<ledger>.jsonl instead of ledger.jsonl. */
  ledger?: string;
  /** Run only these units' jobs; the others are left as they are. */
  units?: string[];
  /** Step 1; defaults to preparing the target clone. */
  prepare?: (context: NightContext) => Promise<void>;
  /** Step 4: push, PR, quality gate and morning report. */
  finish?: (context: NightContext) => Promise<void>;
  /** Aborting finishes the current job and stops. */
  signal?: AbortSignal;
  echo?: (line: string) => void;
  fetch?: typeof fetch;
  /** How free disk space is read; defaults to fs.promises.statfs. */
  statfs?: Statfs;
  now?: () => number;
  leaseMs?: number;
  heartbeatMs?: number;
  retryMs?: number;
  /** Set when this night is one target's part of a fleet. */
  fleet?: FleetPart;
  /** Called once the night is this process's to run; what it returns is called at the end. */
  attend?: (log: NightLog) => Promise<() => void>;
}

/** A target's share of a fleet's night. */
export interface NightSlot {
  deadline: number;
  budgetUsd: number;
  /** How long before the deadline to stop leasing kill-mutant jobs. */
  wrapUpMs: number;
}

export interface FleetPart {
  night: string;
  /** runs/<night>/<target>, where this target's data goes. */
  dir: string;
  /** runs/<night>, whose log gets every line too. */
  root: string;
  name: string;
  slot: NightSlot;
  /** The process's one trace sink; the fleet closes it. */
  trace: TraceSink;
}

/** A live process holds a lease of this night. */
export class NightRunningError extends Error {
  override name = "NightRunningError";
}

/** Returns undefined when the file does not exist. */
export function readJson<T>(file: string): T | undefined {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined;
}

export function writeJson(file: string, value: unknown): void {
  writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

export function moneySpent(nightDir: string): number {
  const file = path.join(nightDir, "spend.jsonl");
  if (!existsSync(file)) return 0;
  let total = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    // A kill can leave a torn line.
    const usd = Number(/^\{"usd":([\d.eE+-]+)\}$/.exec(line)?.[1] ?? 0);
    if (Number.isFinite(usd)) total += usd;
  }
  return total;
}

/** The first time the clock shows HH:MM after `start`. */
export function nextOccurrence(start: number, time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  const date = new Date(start);
  date.setHours(hours!, minutes!, 0, 0);
  if (date.getTime() <= start) date.setDate(date.getDate() + 1);
  return date.getTime();
}

function localDate(time: number): string {
  const date = new Date(time);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

interface NightState {
  startedAt: number;
  finishedAt?: number;
  /** Kept for the night: its queues and worktrees are one per worker. */
  workers?: number;
}

/** The nights under runs/, oldest first. */
export function listNights(runsDir: string): string[] {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name))
    .sort((a, b) => a.localeCompare(b));
}

/**
 * The night `night --resume-only` would resume, or why it has nothing to do: a night with a queue,
 * not finished, whose window the clock is still in. Reads only.
 */
export function resumableNight(
  runsDir: string,
  until: string,
  now: number,
  name?: string,
): { night: string } | { why: string } {
  const night = name ?? listNights(runsDir).at(-1);
  if (night === undefined) return { why: "no night has run yet" };
  const dir = path.join(runsDir, night);
  const state = readJson<NightState>(path.join(dir, "night.json"));
  // A fleet's night keeps a queue per target, one folder down.
  const folders = existsSync(dir)
    ? [dir, ...readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [path.join(dir, e.name)] : []))]
    : [];
  if (!state || !folders.some((folder) => readQueueItems(folder).length > 0)) return { why: `night ${night} has no queue` };
  if (state.finishedAt !== undefined) return { why: `night ${night} is finished` };
  if (now < state.startedAt || now >= nextOccurrence(state.startedAt, until)) {
    return { why: `the window of night ${night} has passed` };
  }
  return { night };
}

/**
 * The latest night is resumed while it is unfinished and its end time has not come, so a
 * restart after midnight stays in the same night. Otherwise the night is today's.
 */
export function openNight(
  runsDir: string,
  until: string,
  now: number,
  workers: number,
  name?: string,
): { night: string; state: NightState & { workers: number }; resumed: boolean } {
  // Named nights are not listed, so a run without a name never resumes one.
  const latest = name ?? listNights(runsDir).at(-1);
  if (latest !== undefined) {
    const state = readJson<NightState>(path.join(runsDir, latest, "night.json"));
    if (state && state.finishedAt === undefined && now < nextOccurrence(state.startedAt, until)) {
      const kept = { ...state, workers: state.workers ?? workers };
      writeJson(path.join(runsDir, latest, "night.json"), kept);
      return { night: latest, state: kept, resumed: true };
    }
  }
  const night = name ?? localDate(now);
  const state = { startedAt: now, workers };
  mkdirSync(path.join(runsDir, night), { recursive: true });
  writeJson(path.join(runsDir, night, "night.json"), state);
  return { night, state, resumed: false };
}

/** A target's folder in a fleet's night, new or resumed. */
function openPart({ night, dir }: FleetPart, now: number, workers: number) {
  const saved = readJson<NightState>(path.join(dir, "night.json"));
  const state = { ...saved, startedAt: saved?.startedAt ?? now, workers: saved?.workers ?? workers };
  mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, "night.json"), state);
  return { night, state, resumed: saved !== undefined };
}

/** Step 1: clone or update the target, check out the night branch and install. */
export async function prepareTarget({ config, night, targetDir }: NightContext): Promise<void> {
  const { target, rootDir } = config;
  if (existsSync(path.join(targetDir, ".git"))) {
    await git(targetDir, ["fetch", "--quiet", "origin"], { timeoutMs: CLONE_TIMEOUT_MS });
  } else {
    mkdirSync(path.dirname(targetDir), { recursive: true });
    await git(rootDir, ["clone", "--quiet", target.repo, targetDir], { timeoutMs: CLONE_TIMEOUT_MS });
  }
  await checkoutBranch(targetDir, `${target.nightBranchPrefix}${night}`, `origin/${target.baseBranch}`);

  const [command, ...args] = buildTestCommand(target.install, []);
  await installStep(targetDir, command!, args);
  await engineFor(target).prepare({ dir: targetDir, config: target });
}

/** Without Sonar the units are ranked by line count. */
export function rankByLines(units: UnitConfig[], targetDir: string) {
  const count = (unit: UnitConfig) => {
    const file = path.join(targetDir, unit.source);
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").length : 0;
  };
  return prioritize(units.map((unit) => ({ unit, lines: count(unit) })).sort((a, b) => b.lines - a.lines));
}

export interface Ranking {
  by: "sonar" | "line count";
  ranked: { unit: UnitConfig; priority: Priority; detail: string }[];
  /** Present when ranked by sonar. */
  measures?: Map<string, FileMeasures>;
  /** Why a configured SonarQube was not used. */
  problem?: string;
}

/** By SonarQube's measures when it is configured and knows the units, else by line count. */
export async function rankUnits(config: LoadedConfig, targetDir: string, fetch?: typeof globalThis.fetch): Promise<Ranking> {
  const token = config.env.SONAR_TOKEN;
  let problem: string | undefined;
  if (config.sonar && token) {
    try {
      const sonar = new SonarClient({ cloud: config.sonar.cloud, token, fetch });
      const measures = await sonar.fileMeasures(config.sonar.projectKey);
      if (config.units.some((unit) => measures.has(unit.source))) {
        const ranked = rankBySonar(config.units, measures).map(({ unit, priority, measures: m }) => ({
          unit,
          priority,
          detail: m ? `complexity ${m.complexity}, coverage ${m.coverage}%` : "not in SonarQube",
        }));
        return { by: "sonar", ranked, measures };
      }
      problem = `SonarQube has no measures for the units in ${config.sonar.projectKey}`;
    } catch (error) {
      problem = (error as Error).message;
    }
  }
  const ranked = rankByLines(config.units, targetDir).map(({ unit, priority, lines }) => ({
    unit,
    priority,
    detail: `${lines} lines`,
  }));
  return { by: "line count", ranked, problem };
}

/** How much of a unit must be done again. "retry" means no Stryker run. */
export type Scan = ScanJob | "retry";

export function decideScan(previous: UnitScan | undefined, hashes: UnitHashes): { scan: Scan; why: string } {
  if (!previous) return { scan: "full", why: "no earlier scan" };
  if (!Array.isArray(previous.survivors)) return { scan: "full", why: "the last scan has no survivor list" };
  if (previous.sourceHash !== hashes.sourceHash) return { scan: "full", why: "the source changed" };
  if (previous.testsHash !== hashes.testsHash) return { scan: "rescan", why: "the tests changed" };
  return { scan: "retry", why: "nothing changed" };
}

const SCAN_NAMES = { full: "full scan", rescan: "scan without known-equivalent mutants", retry: "no scan" };

type RetryReason = "unattempted" | "unmerged" | "dead";

/**
 * Why a survivor of the last scan is tried again, or undefined when it is not. A kill counts
 * only once its Mutant-Id is on the base branch.
 */
function retryReason(
  { config, ledger }: NightContext,
  mutant: Mutant,
  merged: Set<string>,
  now: number,
): RetryReason | undefined {
  const key = mutantKey(mutant);
  const entry = ledger?.mutant(key);
  if (!entry) return "unattempted";
  if (entry.verdict === "killed") return merged.has(key) ? undefined : "unmerged";
  const age = (config.ledger?.retryDeadAfterDays ?? RETRY_DEAD_AFTER_DAYS) * DAY_MS;
  return entry.verdict === "dead" && now - Date.parse(entry.at) > age ? "dead" : undefined;
}

/** The kills on the base branch, and the commit of it that tonight's branch starts from. */
async function readBase({ config, targetDir }: NightContext): Promise<{ ref?: string; merged: Set<string> }> {
  // prepareTarget always leaves a clone; a target without one is read as it is on disk.
  if (!existsSync(path.join(targetDir, ".git"))) return { merged: new Set() };
  const base = `origin/${config.target.baseBranch}`;
  // Where the night branch left the base: tonight's own commits never count, also after a restart.
  const ref = (await git(targetDir, ["merge-base", "HEAD", base])).trim();
  return { ref, merged: await trailerValues(targetDir, base, "Mutant-Id") };
}

/** Decides what tonight does with each unit, once per night, and queues it. */
async function seedQueue(context: NightContext, now: number): Promise<void> {
  const { config, targetDir, nightDir, queue, log, fetch, ledger } = context;
  const queued = new Set(queue.list().map((item) => item.idempotencyKey));
  // Kept, so that a restart does not decide a unit a second time.
  const decisionsFile = path.join(nightDir, "decisions.json");
  const decisions = readJson<Record<string, Scan>>(decisionsFile) ?? {};
  const open = (unit: UnitConfig) => !queued.has(`unit:${unit.source}`) && !Object.hasOwn(decisions, unit.source);
  if (!config.units.some(open)) return;
  const { by, ranked, measures, problem } = await rankUnits(config, targetDir, fetch);
  if (problem) log.log("scout", `cannot rank by SonarQube: ${problem}`);
  // The report quotes the complexity of hard-to-test units.
  if (measures) writeJson(path.join(nightDir, "sonar.json"), Object.fromEntries(measures));
  const count = (priority: string) => ranked.filter((entry) => entry.priority === priority).length;
  log.log(
    "scout",
    `ranked ${ranked.length} units (${by}): ${count("high")} high, ${count("normal")} normal, ${count("low")} low`,
  );

  const { ref, merged } = await readBase(context);
  for (const { unit, priority } of ranked.filter((entry) => open(entry.unit))) {
    const previous = ledger?.unit(unit.source);
    const hashes = await unitHashes(targetDir, unit, config.target.graveyardFile, ref);
    const { scan, why } = decideScan(previous, hashes);
    let retries = "";
    if (scan === "retry") {
      const counts = { unattempted: 0, unmerged: 0, dead: 0 };
      // decideScan chose "retry", so the last scan has its list.
      for (const mutant of previous!.survivors as Mutant[]) {
        const reason = retryReason(context, mutant, merged, now);
        if (reason && enqueueKillMutant(queue, unit, mutant, priority)) counts[reason]++;
      }
      retries =
        `: re-enqueued ${counts.unattempted} never attempted, ` +
        `${counts.unmerged} killed but not on the base branch, ${counts.dead} dead`;
      if (counts.unattempted + counts.unmerged + counts.dead > 0) {
        // Rescoring compares with a baseline, which is the last scan's score.
        const scoresFile = path.join(nightDir, "scores.json");
        const scores = readJson<Scores>(scoresFile) ?? {};
        scores[unit.name] = { source: unit.source, baseline: previous!.score };
        writeJson(scoresFile, scores);
      }
    } else {
      enqueueMutateUnit(queue, unit, priority, scan, hashes);
    }
    log.log("scout", `${unit.name}: ${SCAN_NAMES[scan]} (${why})${retries}`, { unit: unit.name, scan });
    decisions[unit.source] = scan;
    writeJson(decisionsFile, decisions);
  }
}

function recordMutant(
  { night, nightDir, ledger }: NightContext,
  item: WorkQueueItem,
  outcome: Pick<MutantEntry, "verdict" | "commit" | "reason" | "attempts">,
  now: number,
): void {
  if (!ledger || item.kind !== "kill-mutant") return;
  const mutant = mutantOf(item);
  const key = mutantKey(mutant);
  const at = new Date(now).toISOString();
  const { writer, costUsd } = readWriterRecord(nightDir, key);
  const { witness, cases } = readEvidence(nightDir, key);
  const evidence = { ...(witness && { witness }), ...(cases && { probeCases: cases }) };
  ledger.append({ type: "mutant", key, night, at, ...outcome, ...(writer && { writer }), costUsd, ...evidence, mutant });
}

/** Enters what a finished job found into the ledger. */
function recordResult(context: NightContext, item: WorkQueueItem, result: JsonObject, now: number): void {
  const { night, ledger } = context;
  const { verdict, commit, reason } = result;
  if (verdict === "killed" || verdict === "equivalent") {
    const outcome = {
      verdict,
      attempts: item.attempts + 1,
      ...(typeof commit === "string" && { commit }),
      ...(typeof reason === "string" && { reason }),
    } as const;
    recordMutant(context, item, outcome, now);
  }
  if (item.kind === "mutate-unit" && typeof result.sourceHash === "string") {
    ledger?.append({
      type: "unit-scan",
      key: unitOf(item).source,
      sourceHash: result.sourceHash,
      testsHash: String(result.testsHash),
      night,
      mutants: Number(result.mutants),
      survivors: result.survivors as unknown as Mutant[],
      score: result.score as unknown as Score,
    });
  }
}

function logExpired(context: NightContext, expired: readonly WorkQueueItem[], now: number): void {
  const { log } = context;
  for (const item of expired) {
    if (item.state === "dead") {
      recordMutant(context, item, { verdict: "dead", attempts: item.attempts, reason: item.lastError }, now);
    }
    const next = item.state === "dead" ? "no attempts left, needs you" : "queued again";
    log.log("system", `lease expired on ${jobLabel(item)}: ${next}`, { key: item.idempotencyKey });
  }
}

/** After a restart: says what was found and waits for the dead process's leases to run out. */
async function reclaimStaleLeases(
  context: NightContext,
  queues: WorkQueue[],
  now: () => number,
  signal?: AbortSignal,
): Promise<void> {
  const { queue, log } = context;
  const total = (state: string) => queue.list().filter((item) => item.state === state).length;
  const stale = queue.list({ state: "leased" });
  const holders = [...new Set(stale.map(holderPid))].join(", ");
  log.log(
    "system",
    `restart: ${total("done")} done, ${total("queued")} queued, ${stale.length} leased` +
      (stale.length > 0 ? ` (stale, held by pid ${holders})` : ""),
    { counts: countJobs(queue) },
  );
  if (stale.length === 0) return;

  const expiry = Math.max(...stale.map((item) => item.leaseExpiresAt!));
  log.log("system", `waiting for the stale lease to expire at ${formatTime(new Date(expiry))}`);
  await pause(expiry - now() + 50, signal);
  if (signal?.aborted) return;
  // A lease that was renewed meanwhile belongs to a process that is still running.
  for (const each of queues) each.refresh();
  const alive = stale.find((item) =>
    queues.some((each) => (each.get(item.id)?.leaseExpiresAt ?? 0) > item.leaseExpiresAt!),
  );
  if (alive) throw new NightRunningError(`Another night is running (pid ${holderPid(alive)})`);
  for (const each of queues) logExpired(context, each.expireLeases(), now());
}

async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await sleep(Math.max(ms, 10), undefined, { signal });
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
}

async function runJob(
  job: LeasedWork,
  /** The one the job was leased from. */
  queue: WorkQueue,
  handler: JobHandler,
  context: NightContext,
  options: NightOptions,
  /** When each model's rate limit or outage was last logged. */
  deferLogged: Map<string, number>,
) {
  const { log } = context;
  const { item, leaseId } = job;
  const label = jobLabel(item);
  const agent = item.kind === "kill-mutant" ? "hunter" : "mutator";
  const running = { event: "job", worker: context.worker, kind: item.kind, label };
  log.note(agent, `started ${label}`, { ...running, state: "started" });
  noteCounts(context);
  const stopHeartbeat = startHeartbeat(
    queue,
    leaseId,
    (error) => log.log("system", `lost the lease on ${label}: ${error.message}`),
    options.heartbeatMs ?? HEARTBEAT_MS,
  );
  let result: JsonObject | void = undefined;
  let failure: string | undefined;
  let deferred: DeferredError | undefined;
  let final = false;
  try {
    result = await handler(item, context);
  } catch (error) {
    if (error instanceof DeferredError) deferred = error;
    final = error instanceof OwnTestsFailError;
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    stopHeartbeat();
  }

  try {
    if (failure === undefined) {
      // Before completing: after a kill in between, the job runs again and enters the same.
      if (result) recordResult(context, item, result, (options.now ?? Date.now)());
      queue.complete(leaseId, result ? { result } : {});
    } else if (options.signal?.aborted) {
      // Ctrl+C also reaches the child processes, so this is not the job's failure.
      queue.defer(leaseId, "process stopped");
    } else if (deferred) {
      const cause = { event: "deferral", model: deferred.model, error: deferred.name, retryInMs: deferred.retryInMs };
      log.note("system", deferred.message, { ...cause, label });
      // Deferring uses up no attempt.
      queue.defer(leaseId, deferred.message, { retryInMs: deferred.retryInMs });
      const now = (options.now ?? Date.now)();
      const about = `${deferred.name} ${deferred.model}`;
      if (now - (deferLogged.get(about) ?? -Infinity) >= 60_000) {
        deferLogged.set(about, now);
        log.log("system", deferred.message, { key: item.idempotencyKey });
      }
    } else {
      let failed = queue.fail(leaseId, failure, final ? {} : { retryInMs: options.retryMs ?? RETRY_MS });
      // No retry is left to it: the queue dead-letters only a job whose attempts are used up.
      while (final && failed.state === "queued") {
        const again = queue.lease("night-worker", { idempotencyKey: item.idempotencyKey });
        if (!again) break;
        failed = queue.fail(again.leaseId, failure);
      }
      const next = failed.state === "dead" ? "gave up, needs you" : "will retry";
      log.log(agent, `failed ${label} (${next}): ${failure}`, {
        key: item.idempotencyKey,
        attempts: failed.attempts,
        // The message is capped; this keeps all of it.
        error: failure,
      });
      if (failed.state === "dead") {
        const outcome = { verdict: "dead", attempts: failed.attempts, reason: failure } as const;
        recordMutant(context, item, outcome, (options.now ?? Date.now)());
      }
    }
  } catch (error) {
    // The lease ran out (a sleeping laptop, say). The sweep will queue the job again.
    log.log("system", `could not record the outcome of ${label}: ${(error as Error).message}`);
  }
  log.note(agent, `ended ${label}`, { ...running, state: "ended" });
  noteCounts(context);
}

/** The dashboard reads the queue's counts from the events, not from the queue files. */
function noteCounts({ log, queue }: NightContext): void {
  log.note("system", "queue counts", { event: "counts", counts: countJobs(queue) });
}

/** The supervisor or one worker: each runs one job at a time, all of them side by side. */
interface Lane {
  context: NightContext;
  kinds: readonly JobKind[];
  sources: { queue: WorkQueue; accepts: (item: WorkQueueItem) => boolean }[];
  /** The running job, and the queue it was leased from. */
  job?: Promise<void>;
  held?: WorkQueue;
  /** A worker that has said it is waiting for a unit, until it gets a job. */
  idle?: boolean;
}

/** The supervisor takes the main queue; worker n takes its own, in its own worktree. */
function makeLanes(
  context: NightContext,
  queues: NightQueues,
  dirs: string[],
  selected: (item: WorkQueueItem) => boolean,
): Lane[] {
  const supervisor: Lane = {
    context,
    kinds: ["mutate-unit", "rescore-unit"],
    sources: [{ queue: queues.main, accepts: selected }],
  };
  const workers = dirs.map((targetDir, worker): Lane => ({
    context: { ...context, targetDir, worker },
    kinds: ["kill-mutant"],
    sources: [
      { queue: queues.shards[worker]!, accepts: selected },
      // Only a night begun without worker queues has kills here.
      { queue: queues.main, accepts: (item) => selected(item) && queues.workerOf(unitOf(item).source) === worker },
    ],
  }));
  return [supervisor, ...workers];
}

/** Step 3: until nothing is left that may run. */
async function drain(
  context: NightContext,
  options: NightOptions,
  deadline: number,
  wrapUpMs: number,
  selected: (item: WorkQueueItem) => boolean,
  queues: NightQueues,
  lanes: Lane[],
  merge: () => Promise<void>,
): Promise<"disk full" | void> {
  const { queue, log, nightDir } = context;
  const now = options.now ?? Date.now;
  const budget = context.budgetUsd;
  const wrapUpAt = deadline - wrapUpMs;
  let wrappingUp = false;
  let diskLow = false;
  let rescoresQueued = false;
  let waitLogged = false;
  let noWriterLogged = false;
  const deferLogged = new Map<string, number>();
  let mergedAt = now();
  const supervisor = lanes[0]!;

  try {
    while (!options.signal?.aborted) {
    // Checked before anything more is written to the queue.
    const disk = await checkDisk(context.config, options.statfs);
    if (disk.level === "full") {
      log.log("system", fullMessage(disk));
      return "disk full";
    }
    if (options.signal?.aborted) return;
    if (disk.level === "low" && !diskLow) {
      diskLow = true;
      wrappingUp = true;
      log.log("system", lowMessage(disk));
    }
    // Not a queue with a running job: its heartbeat looks after that lease.
    for (const each of queues.all.filter((q) => !lanes.some((lane) => lane.held === q))) {
      logExpired(context, each.expireLeases(), now());
    }
    // Between the supervisor's jobs, so that nothing else is using the night branch's files.
    if (!supervisor.job && now() - mergedAt >= MERGE_EVERY_MS) {
      await merge();
      mergedAt = now();
    }

    const spent = moneySpent(nightDir);
    if (!wrappingUp && (spent >= budget || now() >= wrapUpAt)) {
      wrappingUp = true;
      const reason = spent >= budget ? `the $${budget} budget is spent` : `less than ${Math.round(wrapUpMs / 60_000)} minutes before ${formatTime(new Date(deadline))}`;
      log.log("system", `no more kill-mutant jobs: ${reason}`);
    }
    // Once wrapping up, only the rescoring of committed units is still worth starting.
    const allowed = (lane: Lane) =>
      lane.kinds.filter((kind) => options.handlers[kind] && (!wrappingUp || kind === "rescore-unit"));

    // With no writer free a kill-mutant job would only be skipped through, so none is leased.
    const writerFreeAt = options.handlers["kill-mutant"]?.writerFreeAt?.(context) ?? 0;
    const noWriter = !wrappingUp && writerFreeAt > now();
    if (!noWriter) noWriterLogged = false;

    for (const lane of lanes.filter((each) => !each.job)) {
      const leasable = allowed(lane).filter((kind) => !noWriter || kind !== "kill-mutant");
      for (const source of lane.sources) {
        const job = leaseNext(source.queue, leasable, now(), source.accepts);
        if (!job) continue;
        waitLogged = false;
        const handler = options.handlers[job.item.kind as JobKind]!;
        lane.held = source.queue;
        lane.idle = false;
        lane.job = runJob(job, source.queue, handler, lane.context, options, deferLogged).finally(() => {
          lane.job = undefined;
          lane.held = undefined;
        });
        break;
      }
    }

    const running = lanes.flatMap((lane) => (lane.job ? [lane.job] : []));
    const pending = lanes
      .filter((lane) => !lane.job)
      .flatMap((lane) =>
        lane.sources.flatMap((source) =>
          source.queue
            .list()
            .filter((item) => item.state === "queued" || item.state === "leased")
            .filter((item) => allowed(lane).some((kind) => kind === item.kind) && source.accepts(item)),
        ),
      );

    if (!wrappingUp && options.handlers["kill-mutant"] && (running.length > 0 || pending.length > 0)) {
      for (const [worker, lane] of lanes.slice(1).entries()) {
        const queued = lane.sources.some((source) =>
          source.queue
            .list()
            .some((item) => item.kind === "kill-mutant" && ["queued", "leased"].includes(item.state) && source.accepts(item)),
        );
        if (lane.job || lane.idle || queued) continue;
        lane.idle = true;
        log.log("system", `worker w${worker} idle`);
      }
    }

    // Once the workers' jobs have ended, so that those they deferred are counted too.
    if (noWriter && !noWriterLogged && !lanes.some((lane) => lane.job && lane.context.worker !== undefined)) {
      const jobs = queues.all.flatMap((each) => each.list({ state: "queued", kind: "kill-mutant" })).filter(selected).length;
      if (jobs > 0) {
        const until = formatTime(new Date(writerFreeAt));
        log.log("system", `no writer free until ${until}; ${jobs} job(s) wait`, { until: writerFreeAt, jobs });
        noWriterLogged = true;
      }
    }

    if (running.length === 0 && pending.length === 0) {
      // The rescoring runs on the night branch, so the workers' tests must be on it.
      await merge();
      if (rescoresQueued) return;
      rescoresQueued = true;
      for (const item of queue.list({ state: "done", kind: "kill-mutant" })) {
        if (item.result?.commit && selected(item)) enqueueRescoreUnit(queue, unitOf(item));
      }
      continue;
    }

    const held = (item: WorkQueueItem) => noWriter && item.kind === "kill-mutant";
    const readyAt = (item: WorkQueueItem) =>
      Math.max(item.leaseExpiresAt ?? item.notBefore ?? 0, held(item) ? writerFreeAt : 0);
    const wake = Math.min(...pending.map((item) => readyAt(item) + 50));
    // Kill jobs waiting for a writer have their own line.
    if (running.length === 0 && !waitLogged && !pending.every(held)) {
      log.log("system", `waiting until ${formatTime(new Date(wake))} for ${pending.length} job(s)`);
      waitLogged = true;
    }
    const next = Math.min(
      wake,
      wrappingUp ? Infinity : wrapUpAt,
      supervisor.job ? Infinity : mergedAt + MERGE_EVERY_MS,
    );
    const timer = new AbortController();
    const stop = options.signal ? AbortSignal.any([timer.signal, options.signal]) : timer.signal;
    // Until a job ends or it is time to look again.
    const waits = next === Infinity ? running : [...running, pause(next - now(), stop)];
    await Promise.race(waits).finally(() => timer.abort());
    }
  } finally {
    // However the loop ends, the running jobs finish their step before the queues are closed.
    await Promise.allSettled(lanes.flatMap((lane) => (lane.job ? [lane.job] : [])));
  }
}

export async function runNight(options: NightOptions): Promise<"finished" | "stopped"> {
  const { config, signal } = options;
  const now = options.now ?? Date.now;
  const until = options.until ?? config.until;
  const runsDir = path.join(config.rootDir, "runs");
  // Checked before anything is written. Jobs still see the whole config.
  const chosen = options.units ? selectUnits(config, options.units) : config;
  const selected = (item: WorkQueueItem) => !options.units || options.units.includes(unitOf(item).name);
  const ledgerFile = ledgerPath(config.rootDir, config.target.name, options.ledger);
  // Before the night's folder is made: nothing is written to a disk that is too full.
  const disk = await checkDisk(config, options.statfs);
  if (disk.level !== "ok") throw new DiskError(fullMessage(disk));
  const part = options.fleet;
  const defaultWorkers = config.workers ?? DEFAULT_WORKERS;
  const { night, state, resumed } = part
    ? openPart(part, now(), defaultWorkers)
    : openNight(runsDir, until, now(), defaultWorkers, options.night);
  const { workers } = state;
  const nightDir = part?.dir ?? path.join(runsDir, night);
  const log = createNightLog(nightDir, {
    now: () => new Date(now()),
    secrets: secretValues(config.env),
    echo: options.echo,
    ...(part && { mirror: { dir: part.root, label: part.name } }),
  });
  const budgetUsd = part?.slot.budgetUsd ?? options.budgetUsd ?? config.budgetUsd;
  const queues = openQueues(nightDir, workers, { leaseMs: options.leaseMs, now: options.now });
  const queue = queues.view;
  const branch = { prefix: config.target.nightBranchPrefix, name: night };
  const tracing = part ? { sink: part.trace, close: async () => {} } : createTracing(nightDir, config, log);
  const context: NightContext = {
    trace: tracing.sink,
    config: { ...config, workers, ...(part && { budgetUsd }) },
    fleet: part,
    night,
    nightDir,
    targetDir: path.resolve(config.rootDir, config.target.dir),
    queue,
    log,
    spend: (usd) => {
      appendFileSync(path.join(nightDir, "spend.jsonl"), `${JSON.stringify({ usd })}\n`);
      log.note("system", "spend", { event: "spend", usd, totalUsd: moneySpent(nightDir) });
    },
    budgetUsd,
    signal,
    fetch: options.fetch,
    now,
    ledger: openLedger(ledgerFile, (message) => log.log("system", message)),
  };

  // Not before the leases are reclaimed: another process may turn out to be running this night.
  let started = false;
  let release: (() => void) | undefined;
  // By the real clock, whatever clock the night was given: timers only stop for real sleep.
  const stopWatching = watchSleep((slept) => log.log("system", sleepMessage(slept), { event: "slept", ...slept }));
  try {
    let stoppedByDisk = false;
    // First, as it stops here when another process is running this night.
    if (queue.size() > 0) await reclaimStaleLeases(context, queues.all, now, signal);
    started = true;
    log.note("system", "night process started", { event: "start", workers, budgetUsd: context.budgetUsd });
    release = await options.attend?.(log);
    if (resumed && !signal?.aborted) await recoverTarget(context.targetDir, `${branch.prefix}${night}`, workers);
    // Before anything reads the target: a killed probe may have left a mutant in it.
    for (const file of await restoreLeftovers(runsDir, context.targetDir, config.target.name, part !== undefined)) {
      log.log("system", `restored ${file}, left patched by a process that was stopped`);
    }
    await (options.prepare ?? prepareTarget)(context);
    if (!signal?.aborted) {
      const { nightBranch, dirs } = await setupWorktrees(context.targetDir, branch, workers);
      context.nightBranch = nightBranch;
      // Also completes a queue that a kill left only partly seeded.
      await seedQueue({ ...context, config: { ...chosen, workers } }, now());
      noteCounts(context);
      const unmerged = new Set<number>();
      const merge = () => mergeWorkers(context.targetDir, branch, workers, log, unmerged);
      const lanes = makeLanes(context, queues, dirs, selected);
      const end = part?.slot.deadline ?? nextOccurrence(state.startedAt, until);
      const margin = part?.slot.wrapUpMs ?? WRAP_UP_MS;
      stoppedByDisk = (await drain(context, options, end, margin, selected, queues, lanes, merge)) === "disk full";
    }
    if (signal?.aborted) {
      log.log("system", "process stopped");
      return "stopped";
    }
    // No wrap-up: a report and a branch may not fit.
    if (stoppedByDisk) return "stopped";

    for (const kind of JOB_KINDS) {
      const left = queue.list({ state: "queued", kind }).length;
      if (left > 0 && !options.handlers[kind]) log.log("system", `${left} ${kind} job(s) left queued: not built yet`);
    }
    await options.finish?.(context);
    // Stopped during step 4: the night stays open, so the next start publishes it.
    if (signal?.aborted) return "stopped";
    const held = queue.list().filter((item) => (item.state === "queued" || item.state === "leased") && !selected(item));
    if (held.length > 0) {
      // Left unfinished, so that a run without --units picks them up.
      log.log("system", `${held.length} job(s) of other units left queued: the night stays open`);
    } else {
      writeJson(path.join(nightDir, "night.json"), { ...state, finishedAt: now() });
    }
    return "finished";
  } finally {
    release?.();
    try {
      stopWatching();
      if (started) log.note("system", "night process ended", { event: "end" });
    } catch {
      // A full disk must not hide why the night ended.
    }
    queue.close?.();
    // Last, so that the report is already written.
    await tracing.close();
  }
}
