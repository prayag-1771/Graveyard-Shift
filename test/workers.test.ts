// Parallel workers. SPEC.md section 19. No network, no real model and no real Stryker.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ModelQuota } from "../src/agents/quota.ts";
import { validateConfig } from "../src/config.ts";
import { createNightLog } from "../src/log.ts";
import { listNights, runNight, type Handlers } from "../src/night.ts";
import { enqueueKillMutant } from "../src/queue.ts";
import { writeMorningReport } from "../src/report/morningReport.ts";
import { commitFile, git, status } from "../src/tools/git.ts";
import { applyMutant, restoreLeftovers } from "../src/tools/mutantPatch.ts";
import { mergeWorkers, openQueues, setupWorktrees, workerDir } from "../src/workers.ts";
import { makeTarget, mutant } from "./fixtures/kill-project.ts";
import { allJobs, projectConfig } from "./fixtures/night-project.ts";
import { mathUnit, otherUnit, workerHandlers } from "./fixtures/workers-project.ts";

const NIGHT = { prefix: "graveyard/night-", name: "2026-12-23" };
const NIGHT_BRANCH = "graveyard/night-2026-12-23";

/** A target on the night branch, as prepareTarget leaves it, with an installed package. */
async function setup(t: TestContext) {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const targetDir = path.join(dir, "work", "target");
  await git(targetDir, ["switch", "--quiet", "-c", NIGHT_BRANCH]);
  mkdirSync(path.join(targetDir, "node_modules", "pkg"), { recursive: true });
  writeFileSync(path.join(targetDir, "node_modules", "pkg", "index.js"), "");
  const nightDir = path.join(dir, "runs", "2026-12-23");
  const night = (handlers: Handlers) =>
    runNight({ config: projectConfig(dir), night: "2026-12-23", handlers, prepare: async () => {} });
  const log = () => readFileSync(path.join(nightDir, "night-shift.log"), "utf8");
  const subjects = async (...args: string[]) =>
    (await git(targetDir, ["log", "--format=%s", ...args])).trim().split("\n");
  return { dir, targetDir, nightDir, night, log, subjects };
}

test("two units go to two different workers, and a restart does not move them", async (t) => {
  const { nightDir } = await setup(t);
  mkdirSync(nightDir, { recursive: true });
  const file = path.join(nightDir, "assignments.json");
  const first = openQueues(nightDir, 2);
  enqueueKillMutant(first.view, mathUnit, mutant, "normal");
  enqueueKillMutant(first.view, otherUnit, { ...mutant, file: otherUnit.source }, "normal");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { [mathUnit.source]: 0, [otherUnit.source]: 1 });
  assert.deepEqual(first.shards.map((queue) => queue.list().length), [1, 1]);
  first.view.close?.();
  const saved = readFileSync(file, "utf8");

  const second = openQueues(nightDir, 2);
  // Worker 1 now has the fewest jobs open, but a unit stays where it was.
  const job = second.shards[1]!.lease("w")!;
  second.shards[1]!.complete(job.leaseId);
  enqueueKillMutant(second.view, mathUnit, { ...mutant, replacement: "a * b" }, "normal");
  assert.equal(second.workerOf(mathUnit.source), 0);
  assert.equal(second.workerOf(otherUnit.source), 1);
  assert.equal(readFileSync(file, "utf8"), saved);
  // A new unit goes to the worker with the fewest jobs not yet done.
  assert.equal(second.workerOf("src/third.js"), 1);
  second.view.close?.();
});

test("an idle worker says so once and takes the unit of a later scan", async (t) => {
  const { night, log } = await setup(t);
  const idle = (worker: number) => log().match(new RegExp(`worker w${worker} idle`, "g"))?.length ?? 0;
  const kills: (number | undefined)[] = [];
  await night({
    "mutate-unit": async (item, { queue }) => {
      await sleep(300);
      assert.deepEqual([idle(0), idle(1)], [1, 1]);
      for (const replacement of ["a - b", "a * b"]) {
        enqueueKillMutant(queue, mathUnit, { ...mutant, replacement }, item.priority);
      }
    },
    "kill-mutant": async (_item, { worker }) => void kills.push(worker),
  });
  assert.deepEqual(kills, [0, 0]);
  // Worker 1 had nothing all along, however often the others finished something.
  assert.equal(idle(1), 1);
});

test("workers is optional, and a positive integer", () => {
  const raw = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "graveyard.config.json"), "utf8"));
  delete raw.workers;
  assert.equal(validateConfig(raw).workers, undefined);
  assert.equal(validateConfig({ ...raw, workers: 3 }).workers, 3);
  assert.throws(() => validateConfig({ ...raw, workers: 0 }), /workers/);
});

test("a kill-mutant job goes to its worker's queue, and the view lists every queue once", async (t) => {
  const { nightDir } = await setup(t);
  mkdirSync(nightDir, { recursive: true });
  const queues = openQueues(nightDir, 2);
  for (let i = 0; i < 2; i++) {
    assert.equal(enqueueKillMutant(queues.view, mathUnit, mutant, "normal"), i === 0);
  }
  assert.equal(queues.main.list().length, 0);
  assert.equal(queues.shards[queues.workerOf(mathUnit.source)]!.list().length, 1);
  assert.equal(queues.view.size(), 1);
  queues.view.close?.();
  assert.equal(allJobs(nightDir).list().length, 1);
});

test("two workers commit to their own branches, side by side, and the merge has no conflicts", async (t) => {
  const { dir, targetDir, night, log, subjects } = await setup(t);
  assert.equal(await night(workerHandlers(dir, { together: true })), "finished");

  const seen = readFileSync(path.join(dir, "workers.txt"), "utf8").trim().split("\n").sort();
  assert.deepEqual(seen, [`0 ${NIGHT_BRANCH}-w0 math`, `1 ${NIGHT_BRANCH}-w1 other`]);
  assert.deepEqual(await subjects(`${NIGHT_BRANCH}-w0`, "--not", "main"), ["kill math"]);
  assert.deepEqual(await subjects(`${NIGHT_BRANCH}-w1`, "--not", "main"), ["kill other"]);
  assert.deepEqual((await subjects("--no-merges", "main..HEAD")).sort(), ["kill math", "kill other"]);
  assert.equal((await subjects("--merges", "HEAD")).length, 2);
  assert.doesNotMatch(log(), /could not merge/);
  assert.deepEqual(await status(targetDir), []);
  for (const worker of [0, 1]) {
    const worktree = workerDir(targetDir, worker);
    assert.ok(existsSync(path.join(worktree, "node_modules", "pkg", "index.js")));
    assert.deepEqual(await status(worktree), []);
  }
});

test("a restart reuses the worktrees, and a new night moves them to its branches", async (t) => {
  const { targetDir } = await setup(t);
  const first = await setupWorktrees(targetDir, NIGHT, 2);
  assert.equal(first.nightBranch, NIGHT_BRANCH);
  const kept = path.join(first.dirs[0]!, "half-written.js");
  writeFileSync(kept, "");
  assert.deepEqual((await setupWorktrees(targetDir, NIGHT, 2)).dirs, first.dirs);
  assert.ok(existsSync(kept));

  await git(targetDir, ["switch", "--quiet", "-c", "graveyard/night-2026-12-24"]);
  await setupWorktrees(targetDir, { ...NIGHT, name: "2026-12-24" }, 2);
  const branch = await git(first.dirs[0]!, ["rev-parse", "--abbrev-ref", "HEAD"]);
  assert.equal(branch.trim(), "graveyard/night-2026-12-24-w0");
  assert.equal(existsSync(kept), false);
  assert.ok(existsSync(path.join(targetDir, "node_modules", "pkg", "index.js")));

  // Removed by hand: made again, on the branch it had.
  rmSync(first.dirs[1]!, { recursive: true, force: true });
  await setupWorktrees(targetDir, { ...NIGHT, name: "2026-12-24" }, 2);
  assert.ok(existsSync(path.join(first.dirs[1]!, "src", "math.js")));
});

test("a conflict stops that worker's merges and goes to needs you", async (t) => {
  const { dir, targetDir, nightDir } = await setup(t);
  const { dirs } = await setupWorktrees(targetDir, NIGHT, 2);
  for (const [where, text] of [[targetDir, "night"], [dirs[0]!, "worker 0"], [dirs[1]!, "worker 1"]] as const) {
    const file = text === "worker 1" ? "other.txt" : "clash.txt";
    writeFileSync(path.join(where, file), `${text}\n`);
    await commitFile(where, file, text);
  }
  const stopped = new Set<number>();
  const log = createNightLog(nightDir);
  await mergeWorkers(targetDir, NIGHT, 2, log, stopped);
  await mergeWorkers(targetDir, NIGHT, 2, log, stopped);

  assert.deepEqual([...stopped], [0]);
  assert.deepEqual(await status(targetDir), []);
  assert.ok(existsSync(path.join(targetDir, "other.txt")));
  const text = readFileSync(path.join(nightDir, "night-shift.log"), "utf8");
  assert.equal(text.match(/could not merge graveyard\/night-2026-12-23-w0/g)?.length, 1);
  const report = readFileSync(writeMorningReport(nightDir, projectConfig(dir)).markdown, "utf8");
  assert.match(report, /Worker branches not merged[\s\S]*-w0, worker 0/);
});

test("a SIGKILL during a merge and a restart leave every commit on the night branch exactly once", async (t) => {
  const { dir, targetDir, night, log, subjects } = await setup(t);
  // Git runs this while the merge commit is being made: MERGE_HEAD is there and the files are staged.
  const hook = path.join(targetDir, ".git", "hooks", "pre-merge-commit");
  const wait = "i=0; while [ ! -f .git/release ] && [ $i -lt 60 ]; do sleep 1; i=$((i+1)); done";
  writeFileSync(hook, `#!/bin/sh\ntouch .git/merging\n${wait}\n`, { mode: 0o755 });

  const child = path.join(import.meta.dirname, "fixtures", "workers-child.ts");
  const first = spawn(process.execPath, [child, dir], { stdio: "ignore", detached: process.platform !== "win32" });
  const killTree = () => {
    if (first.exitCode !== null || first.signalCode !== null) return;
    // Git and the hook go too, as when the machine loses power.
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(first.pid), "/T", "/F"]);
    else process.kill(-first.pid!, "SIGKILL");
  };
  t.after(killTree);
  const exited = once(first, "exit");
  for (const limit = Date.now() + 600_000; !existsSync(path.join(targetDir, ".git", "merging")); await sleep(50)) {
    assert.ok(Date.now() < limit && first.exitCode === null, "the first night never reached a merge");
  }
  killTree();
  await exited;
  rmSync(hook);
  writeFileSync(path.join(targetDir, ".git", "release"), "");
  // The merge was part way: its files are there, its commit is not.
  assert.notDeepEqual(await status(targetDir), []);
  // A kill a moment later leaves this too.
  const merging = await git(targetDir, ["rev-parse", `${NIGHT_BRANCH}-w0`]);
  writeFileSync(path.join(targetDir, ".git", "MERGE_HEAD"), merging);
  // A git that was killed while writing leaves its lock.
  writeFileSync(path.join(targetDir, ".git", "index.lock"), "");

  assert.equal(await night(workerHandlers(dir)), "finished");
  assert.deepEqual((await subjects("--no-merges", "main..HEAD")).sort(), ["kill math", "kill other"]);
  assert.equal((await subjects("--merges", "HEAD")).length, 2);
  assert.equal(existsSync(path.join(targetDir, ".git", "MERGE_HEAD")), false);
  assert.deepEqual(await status(targetDir), []);
  assert.doesNotMatch(log(), /could not merge/);
  assert.equal(listNights(path.join(dir, "runs")).length, 1);
});

test("every worker's patch journal is restored, each in its own worktree", async (t) => {
  const { dir, targetDir, nightDir } = await setup(t);
  mkdirSync(nightDir, { recursive: true });
  const { dirs } = await setupWorktrees(targetDir, NIGHT, 2);
  const source = (where: string) => readFileSync(path.join(where, "src", "math.js"), "utf8");
  const original = source(targetDir);
  const changed = { ...mutant, location: { start: { line: 1, column: 43 }, end: { line: 1, column: 48 } } };
  await applyMutant(dirs[0]!, nightDir, changed, "a", 0);
  await applyMutant(dirs[1]!, nightDir, changed, "b", 1);
  assert.ok(existsSync(path.join(nightDir, "patch-w0.json")) && existsSync(path.join(nightDir, "patch-w1.json")));
  assert.equal(source(targetDir), original);
  assert.notEqual(source(dirs[0]!), original);

  assert.equal((await restoreLeftovers(path.join(dir, "runs"), targetDir)).length, 2);
  assert.equal(source(dirs[0]!), original);
  assert.equal(source(dirs[1]!), original);
  assert.equal(existsSync(path.join(nightDir, "patch-w0.json")), false);
});

test("two quota records of one night keep what both saw", async (t) => {
  const { nightDir } = await setup(t);
  mkdirSync(nightDir, { recursive: true });
  const log = createNightLog(nightDir);
  const [a, b] = [new ModelQuota(nightDir, log), new ModelQuota(nightDir, log)];
  const until = Date.now() + 3600_000;
  a.useUp("test:a", until, "daily quota", "writer", []);
  b.useUp("test:b", until, "daily quota", "writer", []);
  const saved = JSON.parse(readFileSync(path.join(nightDir, "quota.json"), "utf8"));
  assert.deepEqual(Object.keys(saved).sort(), ["test:a", "test:b"]);
});
