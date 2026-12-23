// The ablation: the same survivors with witness search and without it. SPEC.md section 23.
// Everything it writes is under runs/<night>/ablation/, and its commits are on no branch.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { WorkQueueItem } from "@future-agi/omega-core/harness-os-process-queue";
import { ladderOf } from "../agents/ladder.ts";
import { DeferredError } from "../agents/rateLimit.ts";
import { secretValues, type LoadedConfig } from "../config.ts";
import { checkDisk, fullMessage, lowMessage, type Statfs } from "../disk.ts";
import { killMutantJob, type KillMutantOptions } from "../jobs/killMutant.ts";
import { createNightLog } from "../log.ts";
import { moneySpent, writeJson, type JobHandler, type NightContext } from "../night.ts";
import { jobLabel, openQueue, readQueueItems } from "../queue.ts";
import { git } from "../tools/git.ts";
import { createTracing } from "../tracing.ts";
import { scratchWorktree } from "../workers.ts";
import type { Rate } from "./metrics.ts";

const MAX_WAIT_MS = 15 * 60_000;
const MAX_DEFERRALS = 20;
/** As a night's kill-mutant job: the first attempt and two more. */
const ATTEMPTS = 3;

export interface Outcome {
  verdict: "killed" | "equivalent" | "dead";
  attempts: number;
}

interface Arm {
  mutants: number;
  killed: number;
  equivalent: number;
  dead: number;
  firstAttempt: Rate;
  meanAttempts: number | null;
}

export interface AblationResult {
  seed: number;
  /** How many mutants were drawn. */
  sample: number;
  /** Only mutants that ran both ways. */
  runs: { key: string; label: string; withWitness: Outcome; withoutWitness: Outcome }[];
  summary: { withWitness: Arm; withoutWitness: Arm };
  stopped?: string;
}

/** The same seed draws the same mutants, whatever order they are given in. */
export function sampleMutants<T extends { key: string }>(all: T[], size: number, seed: number): T[] {
  const rank = ({ key }: T) => createHash("sha256").update(`${seed}\n${key}`).digest("hex");
  return [...all].sort((a, b) => rank(a).localeCompare(rank(b))).slice(0, size);
}

function armOf(outcomes: Outcome[]): Arm {
  const count = (verdict: Outcome["verdict"]) => outcomes.filter((o) => o.verdict === verdict).length;
  const tried = outcomes.filter((o) => o.verdict !== "equivalent");
  const first = tried.filter((o) => o.verdict === "killed" && o.attempts === 1).length;
  return {
    mutants: outcomes.length,
    killed: count("killed"),
    equivalent: count("equivalent"),
    dead: count("dead"),
    firstAttempt: { tried: tried.length, killed: first, rate: tried.length === 0 ? null : first / tried.length },
    meanAttempts: outcomes.length === 0 ? null : outcomes.reduce((sum, o) => sum + o.attempts, 0) / outcomes.length,
  };
}

export interface AblationOptions {
  config: LoadedConfig;
  night: string;
  /** runs/<night> */
  nightDir: string;
  /** The night's folder of each target, with the config that target sees. */
  folders: { dir: string; name?: string; config: LoadedConfig }[];
  sample: number;
  seed: number;
  budgetUsd?: number;
  /** Stand-ins for models and Stryker. */
  job?: KillMutantOptions;
  statfs?: Statfs;
  signal?: AbortSignal;
  echo?: (line: string) => void;
  wait?: (ms: number) => Promise<unknown>;
}

/** Ends the ablation: a run that cannot be finished must not count. */
class Stopped extends Error {}

async function attempt(
  handler: JobHandler,
  item: WorkQueueItem,
  context: NightContext,
  options: AblationOptions,
): Promise<Outcome> {
  const wait = options.wait ?? ((ms) => sleep(ms, undefined, { signal: options.signal }));
  let attempts = 0;
  let deferrals = 0;
  while (attempts < ATTEMPTS) {
    if (options.signal?.aborted) throw new Stopped("stopped");
    const disk = await checkDisk(context.config, options.statfs);
    if (disk.level !== "ok") throw new Stopped(disk.level === "low" ? lowMessage(disk) : fullMessage(disk));
    if (moneySpent(context.nightDir) >= context.budgetUsd) throw new Stopped("the budget is spent");
    try {
      const result = await handler({ ...item, attempts, maxAttempts: ATTEMPTS - 1 }, context);
      return { verdict: result!.verdict as Outcome["verdict"], attempts: attempts + 1 };
    } catch (error) {
      if (options.signal?.aborted) throw new Stopped("stopped");
      if (error instanceof DeferredError) {
        // Deferring uses up no attempt, but a model out for hours ends the comparison.
        if (error.retryInMs > MAX_WAIT_MS || ++deferrals > MAX_DEFERRALS) throw new Stopped(error.message);
        await wait(error.retryInMs);
        continue;
      }
      context.log.log("hunter", `failed ${jobLabel(item)}: ${(error as Error).message}`);
      attempts++;
    }
  }
  return { verdict: "dead", attempts };
}

export async function runAblation(options: AblationOptions): Promise<AblationResult> {
  const { config, night, nightDir, sample, seed } = options;
  if (!options.job?.proberModel && config.models.prober === undefined) {
    throw new Error("the ablation compares witness search on and off: set models.prober");
  }
  const survivors = options.folders.flatMap((folder) =>
    readQueueItems(folder.dir)
      .filter((item) => item.kind === "kill-mutant")
      .map((item) => ({ key: item.idempotencyKey, item, folder })),
  );
  if (survivors.length === 0) throw new Error(`night ${night} has no survivors to sample`);
  const chosen = sampleMutants(survivors, sample, seed);

  const root = path.join(nightDir, "ablation");
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const log = createNightLog(root, { secrets: secretValues(config.env), echo: options.echo });
  const tracing = createTracing(root, config, log);
  const budgetUsd = options.budgetUsd ?? config.budgetUsd;
  const spend = (dir: string, usd: number) => appendFileSync(path.join(dir, "spend.jsonl"), `${JSON.stringify({ usd })}\n`);

  const worktrees = new Map<string, { dir: string; start: string; remove: () => Promise<void> }>();
  /** A target's scratch worktree, at the commit the night started from: none of its tests are in it. */
  const worktreeOf = async ({ target, rootDir }: LoadedConfig) => {
    const known = worktrees.get(target.name);
    if (known) return known;
    const targetDir = path.resolve(rootDir, target.dir);
    const base = `origin/${target.baseBranch}`;
    const branch = `${target.nightBranchPrefix}${night}`;
    const exists = (await git(targetDir, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`])) !== "";
    const start = (await git(targetDir, exists ? ["merge-base", branch, base] : ["rev-parse", base])).trim();
    const made = { ...(await scratchWorktree(targetDir, "ablation", start)), start };
    worktrees.set(target.name, made);
    return made;
  };

  const jobs = {
    withWitness: killMutantJob(options.job),
    withoutWitness: killMutantJob({ ...options.job, proberModel: undefined }),
  };
  const result: AblationResult = {
    seed,
    sample: chosen.length,
    runs: [],
    summary: { withWitness: armOf([]), withoutWitness: armOf([]) },
  };
  const save = () => {
    for (const arm of ["withWitness", "withoutWitness"] as const) {
      result.summary[arm] = armOf(result.runs.map((run) => run[arm]));
    }
    writeJson(path.join(nightDir, "ablation.json"), result);
  };
  try {
    for (const { key, item, folder } of chosen) {
      const worktree = await worktreeOf(folder.config);
      // The same writer for both arms and for every attempt.
      const own: LoadedConfig = { ...folder.config, ladder: [ladderOf(folder.config)[0]!], workers: 1 };
      const outcomes = {} as Record<keyof typeof jobs, Outcome>;
      for (const arm of ["withWitness", "withoutWitness"] as const) {
        await git(worktree.dir, ["reset", "--hard", "--quiet", worktree.start]);
        await git(worktree.dir, ["clean", "-fdq"]);
        const dir = path.join(root, folder.name ?? "", arm);
        mkdirSync(dir, { recursive: true });
        const context: NightContext = {
          config: arm === "withWitness" ? own : { ...own, models: { ...own.models, prober: undefined } },
          night: `${night}-ablation-${arm}`,
          nightDir: dir,
          targetDir: worktree.dir,
          queue: openQueue(dir),
          log,
          // Counted for this arm, and in the ablation's total.
          spend: (usd) => {
            spend(dir, usd);
            spend(root, usd);
          },
          // What is left of the total, on top of what this arm's folder already holds.
          budgetUsd: budgetUsd - moneySpent(root) + moneySpent(dir),
          signal: options.signal,
          trace: tracing.sink,
        };
        outcomes[arm] = await attempt(jobs[arm], item, context, options);
        log.log("hunter", `ablation ${arm}: ${jobLabel(item)} ${outcomes[arm].verdict}`);
      }
      result.runs.push({ key, label: jobLabel(item), ...outcomes });
      save();
    }
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    result.stopped = error.message;
    log.log("system", `ablation stopped: ${error.message}`);
  } finally {
    for (const worktree of worktrees.values()) await worktree.remove();
    await tracing.close();
  }
  save();
  return result;
}
