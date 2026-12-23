// Parallel workers: sharded queues, one git worktree each, and merging their branches. SPEC.md section 19.
import { existsSync, lstatSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { WorkQueue, WorkQueueItem } from "@future-agi/omega-core/harness-os-process-queue";
import type { UnitConfig } from "./config.ts";
import type { NightLog } from "./log.ts";
import { readJson, writeJson } from "./night.ts";
import { openQueue, unitOf } from "./queue.ts";
import { excludeFromGit, git, resetFile } from "./tools/git.ts";

export const MERGE_EVERY_MS = 30 * 60_000;
/** How the log line of a failed merge starts; the report looks for it. */
export const MERGE_FAILED = "could not merge ";
const WORKTREE_TIMEOUT_MS = 10 * 60_000;

export const workerDir = (targetDir: string, worker: number) => `${targetDir}-w${worker}`;
export const workerBranch = (nightBranch: string, worker: number) => `${nightBranch}-w${worker}`;

export interface NightQueues {
  /** mutate-unit and rescore-unit jobs. */
  main: WorkQueue;
  /** The kill-mutant jobs of each worker. */
  shards: WorkQueue[];
  all: WorkQueue[];
  /** All of them as one: it lists every job, and puts a new one in the queue it belongs to. */
  view: WorkQueue;
  /** The worker that does this unit's mutants; a unit without one is assigned now, for the night. */
  workerOf(source: string): number;
}

export function openQueues(
  nightDir: string,
  workers: number,
  options: { leaseMs?: number; now?: () => number } = {},
): NightQueues {
  const main = openQueue(nightDir, options);
  const shards = Array.from({ length: workers }, (_, worker) => openQueue(nightDir, { ...options, worker }));
  const all = [main, ...shards];
  const list: WorkQueue["list"] = (filter) => all.flatMap((queue) => queue.list(filter));
  const file = path.join(nightDir, "assignments.json");
  const workerOf = (source: string) => {
    // No await from here to the write, so two cannot assign at once.
    const assigned = readJson<Record<string, number>>(file) ?? {};
    if (Object.hasOwn(assigned, source)) return assigned[source]!;
    // Jobs already queued, by a night begun before assignments were kept, stay where they are.
    let worker = shards.findIndex((queue) => queue.list().some((item) => unitOf(item).source === source));
    if (worker < 0) {
      const open = shards.map(
        (queue) => queue.list().filter((item) => item.state === "queued" || item.state === "leased").length,
      );
      worker = open.indexOf(Math.min(...open));
    }
    writeJson(file, { ...assigned, [source]: worker });
    return worker;
  };
  const view: WorkQueue = {
    ...main,
    list,
    size: () => list().length,
    enqueue: (input) => {
      if (input.kind !== "kill-mutant") return main.enqueue(input);
      const { source } = input.payload!.unit as unknown as UnitConfig;
      return shards[workerOf(source)]!.enqueue(input);
    },
    close: () => all.forEach((queue) => queue.close?.()),
  };
  return { main, shards, all, view, workerOf };
}

const branchExists = async (repo: string, branch: string) =>
  (await git(repo, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`])) !== "";

const gitDir = async (repo: string, which: "--absolute-git-dir" | "--git-common-dir") =>
  path.resolve(repo, (await git(repo, ["rev-parse", which])).trim());

/**
 * After a kill: removes the locks git left behind and undoes a half-done merge, so that merging
 * again commits it once. Only for a night being resumed, once no other process is running it.
 */
export async function recoverTarget(targetDir: string, nightBranch: string, workers: number): Promise<void> {
  if (!existsSync(path.join(targetDir, ".git"))) return;
  const branches = Array.from({ length: workers }, (_, worker) => workerBranch(nightBranch, worker));
  const common = await gitDir(targetDir, "--git-common-dir");
  const locks = [nightBranch, ...branches].map((branch) => path.join(common, "refs", "heads", `${branch}.lock`));
  const dirs = [targetDir, ...branches.map((_, worker) => workerDir(targetDir, worker))];
  for (const dir of dirs.filter((dir) => existsSync(path.join(dir, ".git")))) {
    const own = await gitDir(dir, "--absolute-git-dir").catch(() => undefined);
    if (own) locks.push(path.join(own, "index.lock"), path.join(own, "HEAD.lock"));
  }
  for (const lock of locks) rmSync(lock, { force: true });

  // Merges only ever happen with the night branch checked out.
  if ((await git(targetDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim() !== nightBranch) return;
  if (existsSync(path.join(await gitDir(targetDir, "--absolute-git-dir"), "MERGE_HEAD"))) {
    await git(targetDir, ["merge", "--quit"]);
    await git(targetDir, ["reset", "--quiet", "HEAD"]);
  }
  // A merge stopped while writing files leaves them behind, and they would block the next one.
  for (const branch of branches) {
    if (!(await branchExists(targetDir, branch))) continue;
    const files = await git(targetDir, ["diff", "--name-only", "-z", `HEAD...${branch}`]);
    for (const file of files.split("\0").filter(Boolean)) await resetFile(targetDir, file);
  }
}

interface Worktree {
  branch?: string;
  locked: boolean;
}

const realPath = (dir: string) => (existsSync(dir) ? realpathSync.native(dir) : path.resolve(dir));

async function listWorktrees(repo: string): Promise<Map<string, Worktree>> {
  const trees = new Map<string, Worktree>();
  let current: Worktree | undefined;
  for (const line of (await git(repo, ["worktree", "list", "--porcelain"])).split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      current = { locked: false };
      trees.set(realPath(line.slice("worktree ".length)), current);
    } else if (line.startsWith("branch refs/heads/")) {
      current!.branch = line.slice("branch refs/heads/".length);
    } else if (line === "locked" || line.startsWith("locked ")) {
      current!.locked = true;
    }
  }
  return trees;
}

/**
 * A detached worktree at `ref` beside the target, for work that must leave every branch alone.
 * Removing it takes the node_modules link away first, so that nothing is deleted through it.
 */
export async function scratchWorktree(targetDir: string, suffix: string, ref: string) {
  if (!existsSync(path.join(targetDir, ".git"))) throw new Error(`the target is not cloned yet: ${targetDir}`);
  const dir = `${targetDir}-${suffix}`;
  const remove = async () => {
    const link = path.join(dir, "node_modules");
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    await git(targetDir, ["worktree", "prune"]);
  };
  await remove();
  await excludeFromGit(targetDir, "node_modules");
  await git(targetDir, ["worktree", "add", "--quiet", "--detach", dir, ref], { timeoutMs: WORKTREE_TIMEOUT_MS });
  linkModules(targetDir, dir);
  return { dir, remove };
}

function linkModules(targetDir: string, dir: string): void {
  const source = path.join(targetDir, "node_modules");
  const link = path.join(dir, "node_modules");
  if (!existsSync(source) || lstatSync(link, { throwIfNoEntry: false })) return;
  symlinkSync(path.resolve(source), link, process.platform === "win32" ? "junction" : "dir");
}

/**
 * Makes or reuses each worker's worktree, on a branch from the night branch that the target has
 * checked out. A target that is not a git repository (only a test leaves one) is shared.
 */
export async function setupWorktrees(
  targetDir: string,
  night: { prefix: string; name: string },
  workers: number,
): Promise<{ nightBranch?: string; dirs: string[] }> {
  if (!existsSync(path.join(targetDir, ".git"))) return { dirs: Array<string>(workers).fill(targetDir) };
  const nightBranch = (await git(targetDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  // No slash after it: a symlink is not a directory to git.
  await excludeFromGit(targetDir, "node_modules");
  await git(targetDir, ["worktree", "prune"]);
  const trees = await listWorktrees(targetDir);
  const dirs: string[] = [];
  for (let worker = 0; worker < workers; worker++) {
    const dir = workerDir(targetDir, worker);
    const branch = workerBranch(`${night.prefix}${night.name}`, worker);
    let tree = trees.get(realPath(dir));
    // Git keeps a worktree locked while it is being made: a kill then left it half checked out.
    if (tree && (tree.locked || !existsSync(path.join(dir, ".git")))) {
      await git(targetDir, ["worktree", "unlock", dir]).catch(() => {});
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      await git(targetDir, ["worktree", "prune"]);
      tree = undefined;
    }
    const exists = await branchExists(targetDir, branch);
    if (!tree) {
      const from = exists ? [dir, branch] : ["--no-track", "-b", branch, dir, "HEAD"];
      await git(targetDir, ["worktree", "add", "--quiet", ...from], { timeoutMs: WORKTREE_TIMEOUT_MS });
    } else if (tree.branch !== branch) {
      // Left over from an earlier night.
      await git(dir, ["reset", "--hard", "--quiet"]);
      await git(dir, ["clean", "-fdq"]);
      const start = (await git(targetDir, ["rev-parse", "HEAD"])).trim();
      await git(dir, ["switch", "--quiet", ...(exists ? [branch] : ["--no-track", "-c", branch, start])]);
    }
    linkModules(targetDir, dir);
    rmSync(path.join(dir, ".stryker-tmp"), { recursive: true, force: true });
    dirs.push(dir);
  }
  return { nightBranch, dirs };
}

/**
 * Merges each worker branch into the night branch. Their files are disjoint, so a failure is a bug:
 * that worker is added to `stopped` and not merged again.
 */
export async function mergeWorkers(
  targetDir: string,
  night: { prefix: string; name: string },
  workers: number,
  log: NightLog,
  stopped: Set<number>,
): Promise<void> {
  if (!existsSync(path.join(targetDir, ".git"))) return;
  for (let worker = 0; worker < workers; worker++) {
    const branch = workerBranch(`${night.prefix}${night.name}`, worker);
    if (stopped.has(worker) || !(await branchExists(targetDir, branch))) continue;
    const commits = Number(await git(targetDir, ["rev-list", "--count", `HEAD..${branch}`]));
    if (commits === 0) continue;
    try {
      await git(targetDir, ["merge", "--no-ff", "--no-edit", "--quiet", branch]);
      log.log("system", `merged ${commits} commit(s) of ${branch}`);
    } catch (error) {
      await git(targetDir, ["merge", "--abort"]).catch(() => {});
      stopped.add(worker);
      log.log("system", `${MERGE_FAILED}${branch}, worker ${worker} is no longer merged: ${(error as Error).message}`);
    }
  }
}
