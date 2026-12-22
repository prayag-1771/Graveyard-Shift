// The supervisor of one night. See SPEC.md section 8.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { JsonObject, TraceSink } from "@future-agi/omega-core";
import type { LeasedWork, WorkQueue, WorkQueueItem } from "@future-agi/omega-core/harness-os-process-queue";
import { readWriterRecord } from "./agents/ladder.ts";
import { DeferredError } from "./agents/rateLimit.ts";
import { secretValues, selectUnits, type LoadedConfig, type UnitConfig } from "./config.ts";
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
  openQueue,
  startHeartbeat,
  unitOf,
  type JobKind,
  type ScanJob,
} from "./queue.ts";
import { unitHashes, type UnitHashes } from "./state/hashes.ts";
import { ledgerPath, openLedger, type Ledger, type MutantEntry, type UnitScan } from "./state/ledger.ts";
import { runCommand } from "./tools/exec.ts";
import { checkoutBranch, git, trailerValues } from "./tools/git.ts";
import { restoreLeftovers } from "./tools/mutantPatch.ts";
import { readEvidence } from "./tools/probe.ts";
import { createTracing } from "./tracing.ts";
import { prioritize, rankBySonar, SonarClient, type FileMeasures, type Priority } from "./tools/sonar.ts";
import { mutantKey, type Mutant, type Score } from "./tools/stryker.ts";
import { buildTestCommand } from "./tools/testRunner.ts";

const WRAP_UP_MS = 45 * 60_000;
const RETRY_MS = 60_000;
const CLONE_TIMEOUT_MS = 10 * 60_000;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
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
}

/** What it returns is kept on the done job as its result. Throwing fails the attempt. */
export type JobHandler = (item: WorkQueueItem, context: NightContext) => Promise<JsonObject | void>;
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
}

/** The nights under runs/, oldest first. */
export function listNights(runsDir: string): string[] {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name))
    .sort((a, b) => a.localeCompare(b));
}

/**
 * The latest night is resumed while it is unfinished and its end time has not come, so a
 * restart after midnight stays in the same night. Otherwise the night is today's.
 */
function openNight(runsDir: string, until: string, now: number, name?: string): { night: string; state: NightState } {
  // Named nights are not listed, so a run without a name never resumes one.
  const latest = name ?? listNights(runsDir).at(-1);
  if (latest !== undefined) {
    const state = readJson<NightState>(path.join(runsDir, latest, "night.json"));
    if (state && state.finishedAt === undefined && now < nextOccurrence(state.startedAt, until)) {
      return { night: latest, state };
    }
  }
  const night = name ?? localDate(now);
  const state: NightState = { startedAt: now };
  mkdirSync(path.join(runsDir, night), { recursive: true });
  writeJson(path.join(runsDir, night, "night.json"), state);
  return { night, state };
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

  const run = async (command: string, args: string[]) => {
    const result = await runCommand(command, args, {
      cwd: targetDir,
      timeoutMs: INSTALL_TIMEOUT_MS,
      maxOutputChars: 4000,
    });
    if (result.timedOut || result.exitCode !== 0) {
      const how = result.timedOut ? "timed out" : `exit ${result.exitCode}`;
      throw new Error(`${command} ${args.join(" ")} failed (${how}):\n${result.output}`);
    }
  };
  const [command, ...args] = buildTestCommand(target.install, []);
  await run(command!, args);
  if (!existsSync(path.join(targetDir, "node_modules", "@stryker-mutator", "core"))) {
    await run("npm", ["install", "--no-save", "@stryker-mutator/core"]);
  }
  rmSync(path.join(targetDir, ".stryker-tmp"), { recursive: true, force: true });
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
async function reclaimStaleLeases(context: NightContext, now: () => number, signal?: AbortSignal): Promise<void> {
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
  queue.refresh();
  const alive = stale.find((item) => (queue.get(item.id)?.leaseExpiresAt ?? 0) > item.leaseExpiresAt!);
  if (alive) throw new Error(`Another night is running (pid ${holderPid(alive)})`);
  logExpired(context, queue.expireLeases(), now());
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
  handler: JobHandler,
  context: NightContext,
  options: NightOptions,
  /** When each model's rate limit or outage was last logged. */
  deferLogged: Map<string, number>,
) {
  const { queue, log } = context;
  const { item, leaseId } = job;
  const label = jobLabel(item);
  const agent = item.kind === "kill-mutant" ? "hunter" : "mutator";
  const stopHeartbeat = startHeartbeat(
    queue,
    leaseId,
    (error) => log.log("system", `lost the lease on ${label}: ${error.message}`),
    options.heartbeatMs ?? HEARTBEAT_MS,
  );
  let result: JsonObject | void = undefined;
  let failure: string | undefined;
  let deferred: DeferredError | undefined;
  try {
    result = await handler(item, context);
  } catch (error) {
    if (error instanceof DeferredError) deferred = error;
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
      // Deferring uses up no attempt.
      queue.defer(leaseId, deferred.message, { retryInMs: deferred.retryInMs });
      const now = (options.now ?? Date.now)();
      const about = `${deferred.name} ${deferred.model}`;
      if (now - (deferLogged.get(about) ?? -Infinity) >= 60_000) {
        deferLogged.set(about, now);
        log.log("system", deferred.message, { key: item.idempotencyKey });
      }
    } else {
      const failed = queue.fail(leaseId, failure, { retryInMs: options.retryMs ?? RETRY_MS });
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
}

/** Step 3: one job at a time until nothing is left that may run. */
async function drain(
  context: NightContext,
  options: NightOptions,
  deadline: number,
  selected: (item: WorkQueueItem) => boolean,
): Promise<"disk full" | void> {
  const { queue, log, nightDir } = context;
  const now = options.now ?? Date.now;
  const budget = context.budgetUsd;
  const wrapUpAt = deadline - WRAP_UP_MS;
  let wrappingUp = false;
  let diskLow = false;
  let rescoresQueued = false;
  let waitLogged = false;
  const deferLogged = new Map<string, number>();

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
    logExpired(context, queue.expireLeases(), now());

    const spent = moneySpent(nightDir);
    if (!wrappingUp && (spent >= budget || now() >= wrapUpAt)) {
      wrappingUp = true;
      const reason = spent >= budget ? `the $${budget} budget is spent` : `less than 45 minutes before ${formatTime(new Date(deadline))}`;
      log.log("system", `no more kill-mutant jobs: ${reason}`);
    }
    // Once wrapping up, only the rescoring of committed units is still worth starting.
    const kinds = (wrappingUp ? (["rescore-unit"] as const) : JOB_KINDS).filter((kind) => options.handlers[kind]);

    const job = leaseNext(queue, kinds, now(), selected);
    if (job) {
      waitLogged = false;
      await runJob(job, options.handlers[job.item.kind as JobKind]!, context, options, deferLogged);
      continue;
    }

    const pending = queue
      .list()
      .filter((item) => (item.state === "queued" || item.state === "leased") && kinds.some((kind) => kind === item.kind))
      .filter(selected);
    if (pending.length > 0) {
      const wake = Math.min(...pending.map((item) => (item.leaseExpiresAt ?? item.notBefore ?? 0) + 50));
      if (!waitLogged) log.log("system", `waiting until ${formatTime(new Date(wake))} for ${pending.length} job(s)`);
      waitLogged = true;
      await pause((wrappingUp ? wake : Math.min(wake, wrapUpAt)) - now(), options.signal);
      continue;
    }

    if (rescoresQueued) return;
    rescoresQueued = true;
    for (const item of queue.list({ state: "done", kind: "kill-mutant" })) {
      if (item.result?.commit && selected(item)) enqueueRescoreUnit(queue, unitOf(item));
    }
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
  const { night, state } = openNight(runsDir, until, now(), options.night);
  const nightDir = path.join(runsDir, night);
  const log = createNightLog(nightDir, {
    now: () => new Date(now()),
    secrets: secretValues(config.env),
    echo: options.echo,
  });
  const queue = openQueue(nightDir, { leaseMs: options.leaseMs, now: options.now });
  const tracing = createTracing(nightDir, config, log);
  const context: NightContext = {
    trace: tracing.sink,
    config,
    night,
    nightDir,
    targetDir: path.resolve(config.rootDir, config.target.dir),
    queue,
    log,
    spend: (usd) => appendFileSync(path.join(nightDir, "spend.jsonl"), `${JSON.stringify({ usd })}\n`),
    budgetUsd: options.budgetUsd ?? config.budgetUsd,
    signal,
    fetch: options.fetch,
    now,
    ledger: openLedger(ledgerFile, (message) => log.log("system", message)),
  };

  try {
    let stoppedByDisk = false;
    // Before anything reads the target: a killed probe may have left a mutant in it.
    for (const file of await restoreLeftovers(runsDir, context.targetDir)) {
      log.log("system", `restored ${file}, left patched by a process that was stopped`);
    }
    await (options.prepare ?? prepareTarget)(context);
    if (queue.size() > 0) await reclaimStaleLeases(context, now, signal);
    if (!signal?.aborted) {
      // Also completes a queue that a kill left only partly seeded.
      await seedQueue({ ...context, config: chosen }, now());
      stoppedByDisk = (await drain(context, options, nextOccurrence(state.startedAt, until), selected)) === "disk full";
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
    queue.close?.();
    // Last, so that the report is already written.
    await tracing.close();
  }
}
