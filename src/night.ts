// The supervisor of one night. See SPEC.md section 8.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { JsonObject } from "@future-agi/omega-core";
import type { LeasedWork, WorkQueue, WorkQueueItem } from "@future-agi/omega-core/harness-os-process-queue";
import { RateLimitError } from "./agents/rateLimit.ts";
import { secretValues, type LoadedConfig, type UnitConfig } from "./config.ts";
import { createNightLog, formatTime, type NightLog } from "./log.ts";
import {
  countJobs,
  enqueueMutateUnit,
  enqueueRescoreUnit,
  HEARTBEAT_MS,
  holderPid,
  JOB_KINDS,
  jobLabel,
  leaseNext,
  openQueue,
  startHeartbeat,
  unitOf,
  type JobKind,
} from "./queue.ts";
import { runCommand } from "./tools/exec.ts";
import { checkoutBranch, git } from "./tools/git.ts";
import { buildTestCommand } from "./tools/testRunner.ts";

const WRAP_UP_MS = 45 * 60_000;
const RETRY_MS = 60_000;
const CLONE_TIMEOUT_MS = 10 * 60_000;
const INSTALL_TIMEOUT_MS = 15 * 60_000;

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
  /** Step 1; defaults to preparing the target clone. */
  prepare?: (context: NightContext) => Promise<void>;
  /** Step 4: push, PR, quality gate and morning report. */
  finish?: (context: NightContext) => Promise<void>;
  /** Aborting finishes the current job and stops. */
  signal?: AbortSignal;
  echo?: (line: string) => void;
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
    .sort();
}

/**
 * The latest night is resumed while it is unfinished and its end time has not come, so a
 * restart after midnight stays in the same night. Otherwise the night is today's.
 */
function openNight(runsDir: string, until: string, now: number): { night: string; state: NightState } {
  const latest = listNights(runsDir).at(-1);
  if (latest !== undefined) {
    const state = readJson<NightState>(path.join(runsDir, latest, "night.json"));
    if (state && state.finishedAt === undefined && now < nextOccurrence(state.startedAt, until)) {
      return { night: latest, state };
    }
  }
  const night = localDate(now);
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

/** Without Sonar the units are ranked by line count: top quarter high, bottom quarter low. */
export function rankByLines(units: UnitConfig[], targetDir: string) {
  const lines = (unit: UnitConfig) => {
    const file = path.join(targetDir, unit.source);
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").length : 0;
  };
  const quarter = Math.round(units.length / 4);
  return units
    .map((unit) => ({ unit, lines: lines(unit) }))
    .sort((a, b) => b.lines - a.lines)
    .map(({ unit }, i) => ({
      unit,
      priority: i < quarter ? ("high" as const) : i < units.length - quarter ? ("normal" as const) : ("low" as const),
    }));
}

function seedQueue({ config, targetDir, queue, log }: NightContext): void {
  const ranked = rankByLines(config.units, targetDir);
  const added = ranked.filter(({ unit, priority }) => enqueueMutateUnit(queue, unit, priority));
  if (added.length === 0) return;
  const count = (priority: string) => ranked.filter((entry) => entry.priority === priority).length;
  log.log(
    "scout",
    `ranked ${ranked.length} units (line count): ${count("high")} high, ${count("normal")} normal, ${count("low")} low`,
  );
}

function logExpired(log: NightLog, expired: readonly WorkQueueItem[]): void {
  for (const item of expired) {
    const next = item.state === "dead" ? "no attempts left, needs you" : "queued again";
    log.log("system", `lease expired on ${jobLabel(item)}: ${next}`, { key: item.idempotencyKey });
  }
}

/** After a restart: says what was found and waits for the dead process's leases to run out. */
async function reclaimStaleLeases({ queue, log }: NightContext, now: () => number, signal?: AbortSignal): Promise<void> {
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
  logExpired(log, queue.expireLeases());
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
  /** When each model's rate limit was last logged. */
  rateLogged: Map<string, number>,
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
  let limited: RateLimitError | undefined;
  try {
    result = await handler(item, context);
  } catch (error) {
    if (error instanceof RateLimitError) limited = error;
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    stopHeartbeat();
  }

  try {
    if (failure === undefined) {
      queue.complete(leaseId, result ? { result } : {});
    } else if (options.signal?.aborted) {
      // Ctrl+C also reaches the child processes, so this is not the job's failure.
      queue.defer(leaseId, "process stopped");
    } else if (limited) {
      // Deferring uses up no attempt.
      queue.defer(leaseId, limited.message, { retryInMs: limited.retryInMs });
      const now = (options.now ?? Date.now)();
      if (now - (rateLogged.get(limited.model) ?? -Infinity) >= 60_000) {
        rateLogged.set(limited.model, now);
        log.log("system", limited.message, { key: item.idempotencyKey });
      }
    } else {
      const failed = queue.fail(leaseId, failure, { retryInMs: options.retryMs ?? RETRY_MS });
      const next = failed.state === "dead" ? "gave up, needs you" : "will retry";
      log.log(agent, `failed ${label} (${next}): ${failure}`, { key: item.idempotencyKey, attempts: failed.attempts });
    }
  } catch (error) {
    // The lease ran out (a sleeping laptop, say). The sweep will queue the job again.
    log.log("system", `could not record the outcome of ${label}: ${(error as Error).message}`);
  }
}

/** Step 3: one job at a time until nothing is left that may run. */
async function drain(context: NightContext, options: NightOptions, deadline: number): Promise<void> {
  const { queue, log, nightDir } = context;
  const now = options.now ?? Date.now;
  const budget = context.budgetUsd;
  const wrapUpAt = deadline - WRAP_UP_MS;
  let wrappingUp = false;
  let rescoresQueued = false;
  let waitLogged = false;
  const rateLogged = new Map<string, number>();

  while (!options.signal?.aborted) {
    logExpired(log, queue.expireLeases());

    const spent = moneySpent(nightDir);
    if (!wrappingUp && (spent >= budget || now() >= wrapUpAt)) {
      wrappingUp = true;
      const reason = spent >= budget ? `the $${budget} budget is spent` : `less than 45 minutes before ${formatTime(new Date(deadline))}`;
      log.log("system", `no more kill-mutant jobs: ${reason}`);
    }
    // Once wrapping up, only the rescoring of committed units is still worth starting.
    const kinds = (wrappingUp ? (["rescore-unit"] as const) : JOB_KINDS).filter((kind) => options.handlers[kind]);

    const job = leaseNext(queue, kinds, now());
    if (job) {
      waitLogged = false;
      await runJob(job, options.handlers[job.item.kind as JobKind]!, context, options, rateLogged);
      continue;
    }

    const pending = queue
      .list()
      .filter((item) => (item.state === "queued" || item.state === "leased") && kinds.some((kind) => kind === item.kind));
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
      if (item.result?.commit) enqueueRescoreUnit(queue, unitOf(item));
    }
  }
}

export async function runNight(options: NightOptions): Promise<"finished" | "stopped"> {
  const { config, signal } = options;
  const now = options.now ?? Date.now;
  const until = options.until ?? config.until;
  const runsDir = path.join(config.rootDir, "runs");
  const { night, state } = openNight(runsDir, until, now());
  const nightDir = path.join(runsDir, night);
  const log = createNightLog(nightDir, {
    now: () => new Date(now()),
    secrets: secretValues(config.env),
    echo: options.echo,
  });
  const queue = openQueue(nightDir, { leaseMs: options.leaseMs, now: options.now });
  const context: NightContext = {
    config,
    night,
    nightDir,
    targetDir: path.resolve(config.rootDir, config.target.dir),
    queue,
    log,
    spend: (usd) => appendFileSync(path.join(nightDir, "spend.jsonl"), `${JSON.stringify({ usd })}\n`),
    budgetUsd: options.budgetUsd ?? config.budgetUsd,
    signal,
  };

  try {
    await (options.prepare ?? prepareTarget)(context);
    if (queue.size() > 0) await reclaimStaleLeases(context, now, signal);
    if (!signal?.aborted) {
      // Also completes a queue that a kill left only partly seeded.
      seedQueue(context);
      await drain(context, options, nextOccurrence(state.startedAt, until));
    }
    if (signal?.aborted) {
      log.log("system", "process stopped");
      return "stopped";
    }

    for (const kind of JOB_KINDS) {
      const left = queue.list({ state: "queued", kind }).length;
      if (left > 0 && !options.handlers[kind]) log.log("system", `${left} ${kind} job(s) left queued: not built yet`);
    }
    await options.finish?.(context);
    writeJson(path.join(nightDir, "night.json"), { ...state, finishedAt: now() });
    return "finished";
  } finally {
    queue.close?.();
  }
}
