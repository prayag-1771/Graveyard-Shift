import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { run } from "../src/cli.ts";
import { mutateUnitJob } from "../src/jobs/mutateUnit.ts";
import {
  listNights,
  moneySpent,
  nextOccurrence,
  prepareTarget,
  rankByLines,
  runNight,
  type NightContext,
  type NightOptions,
} from "../src/night.ts";
import { countJobs, enqueueKillMutant, enqueueMutateUnit, jobLabel, openQueue, startHeartbeat } from "../src/queue.ts";
import { git } from "../src/tools/git.ts";
import { parseReport, survivors } from "../src/tools/stryker.ts";
import { allJobs, calls, makeProject, projectConfig, recordingHandler } from "./fixtures/night-project.ts";

const fixtureReport = path.join(import.meta.dirname, "fixtures", "stryker-report.duration.json");
const mutants = survivors(parseReport(readFileSync(fixtureReport, "utf8")));

function project(t: TestContext, units: string[]): string {
  const dir = makeProject(units);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** 01:00 on the night of 2026-12-23, local time. */
const ONE_AM = new Date(2026, 11, 23, 1, 0).getTime();

const night = (dir: string, options: Partial<NightOptions>) =>
  // Every test with a clock of its own starts at 01:00 or 23:00, well before this end.
  runNight({ config: projectConfig(dir), handlers: {}, prepare: async () => {}, ...(options.now && { until: "08:30" }), ...options });

const nightDir = (dir: string, date = "2026-12-23") => path.join(dir, "runs", date);
const logOf = (dir: string, date?: string) => readFileSync(path.join(nightDir(dir, date), "night-shift.log"), "utf8");

test("jobs run in priority order, oldest first within a priority", async (t) => {
  const dir = project(t, ["low", "normal1", "high", "normal2"]);
  mkdirSync(nightDir(dir), { recursive: true });
  const queue = openQueue(nightDir(dir), { now: () => ONE_AM });
  for (const [name, priority] of [["low", "low"], ["normal1", "normal"], ["high", "high"], ["normal2", "normal"]] as const) {
    enqueueMutateUnit(queue, { name, source: `src/${name}.js`, tests: ["a.js"] }, priority);
  }
  writeFileSync(path.join(nightDir(dir), "night.json"), JSON.stringify({ startedAt: ONE_AM }));

  await night(dir, { now: () => ONE_AM, handlers: { "mutate-unit": recordingHandler(dir) } });
  assert.deepEqual(calls(dir), ["high", "normal1", "normal2", "low"]);
});

test("a failing job retries, then goes dead and is not queued again", async (t) => {
  const dir = project(t, ["bad"]);
  let runs = 0;
  const options: Partial<NightOptions> = {
    retryMs: 20,
    handlers: {
      "mutate-unit": async () => {
        runs++;
        throw new Error("boom");
      },
    },
  };
  assert.equal(await night(dir, options), "finished");
  // Omega dead-letters a job when its failed attempts exceed maxAttempts (3).
  assert.equal(runs, 4);
  const [date] = listNights(path.join(dir, "runs"));
  assert.deepEqual(countJobs(openQueue(nightDir(dir, date))), { "mutate-unit": { dead: 1 } });
  assert.match(logOf(dir, date), /failed mutate-unit bad \(gave up, needs you\): boom/);

  await night(dir, options);
  assert.equal(runs, 4);
});

test("near --until, no more kill-mutant jobs are leased, and committed units are rescored", async (t) => {
  const dir = project(t, ["a", "b"]);
  let clock = ONE_AM;
  const ran: string[] = [];
  await night(dir, {
    now: () => clock,
    // The clock jumps here without the heartbeat running, so the lease must outlast the jump.
    leaseMs: 24 * 60 * 60_000,
    until: "03:00",
    handlers: {
      "mutate-unit": async (item, { queue }) => {
        const unit = item.payload.unit as { name: string; source: string; tests: string[] };
        ran.push(unit.name);
        if (unit.name === "a") for (const m of mutants.slice(0, 3)) enqueueKillMutant(queue, unit, m, item.priority);
      },
      "kill-mutant": async () => {
        ran.push("kill");
        clock = new Date(2026, 11, 23, 2, 15).getTime(); // 45 minutes before --until
        return { verdict: "killed", commit: "abc123" };
      },
      "rescore-unit": async (item) => void ran.push(jobLabel(item)),
    },
  });
  // Unit a ranks above b, so its mutants come before b's Stryker run, which the cut-off then holds back.
  assert.deepEqual(ran, ["a", "kill", "rescore-unit a"]);
  assert.deepEqual(countJobs(allJobs(nightDir(dir)))["kill-mutant"], { done: 1, queued: 2 });
  assert.match(logOf(dir), /02:15 system {3}no more kill-mutant jobs: less than 45 minutes before 03:00/);
});

test("a spent budget stops kill-mutant jobs", async (t) => {
  const dir = project(t, ["a"]);
  let kills = 0;
  await night(dir, {
    now: () => ONE_AM,
    budgetUsd: 1,
    handlers: {
      "mutate-unit": async (item, { queue }) => {
        const unit = item.payload.unit as { name: string; source: string; tests: string[] };
        for (const m of mutants.slice(0, 3)) enqueueKillMutant(queue, unit, m, item.priority);
      },
      "kill-mutant": async (_item, { spend }) => {
        kills++;
        spend(0.6);
      },
    },
  });
  assert.equal(kills, 2);
  assert.equal(moneySpent(nightDir(dir)), 1.2);
  assert.match(logOf(dir), /the \$1 budget is spent/);
});

test("Ctrl+C finishes the current job and leaves the rest queued", async (t) => {
  const dir = project(t, ["a", "b"]);
  const stop = new AbortController();
  const result = await night(dir, {
    now: () => ONE_AM,
    signal: stop.signal,
    handlers: { "mutate-unit": async () => stop.abort() },
  });
  assert.equal(result, "stopped");
  assert.deepEqual(countJobs(openQueue(nightDir(dir))), { "mutate-unit": { done: 1, queued: 1 } });
  assert.match(logOf(dir), /process stopped/);
});

test("an unfinished night is resumed after midnight", async (t) => {
  const dir = project(t, ["a"]);
  const stop = new AbortController();
  stop.abort();
  await night(dir, { now: () => new Date(2026, 11, 22, 23, 0).getTime(), signal: stop.signal });
  await night(dir, { now: () => ONE_AM, handlers: { "mutate-unit": recordingHandler(dir) } });
  assert.deepEqual(calls(dir), ["a"]);
  assert.equal(existsSync(nightDir(dir)), false);
});

test("--until is the next time the clock shows it", () => {
  assert.equal(nextOccurrence(ONE_AM, "07:30"), new Date(2026, 11, 23, 7, 30).getTime());
  assert.equal(nextOccurrence(ONE_AM, "01:00"), new Date(2026, 11, 24, 1, 0).getTime());
});

test("without Sonar, units are ranked by line count", (t) => {
  const dir = project(t, ["a"]);
  const units = [2, 40, 10, 5].map((lines) => {
    writeFileSync(path.join(dir, `${lines}.js`), "x\n".repeat(lines));
    return { name: String(lines), source: `${lines}.js`, tests: ["a.js"] };
  });
  assert.deepEqual(
    rankByLines(units, dir).map(({ unit, priority }) => [unit.name, priority]),
    [["40", "high"], ["10", "normal"], ["5", "normal"], ["2", "low"]],
  );
});

test("the heartbeat keeps a lease alive and reports a lost one", async (t) => {
  const dir = project(t, ["a"]);
  const queue = openQueue(dir, { leaseMs: 300 });
  enqueueMutateUnit(queue, { name: "a", source: "a.js", tests: ["a.js"] }, "normal");
  const { leaseId } = queue.lease("w")!;
  const lost: Error[] = [];
  const stop = startHeartbeat(queue, leaseId, (error) => lost.push(error), 50);
  await sleep(600);
  assert.equal(queue.expireLeases().length, 0);
  queue.complete(leaseId);
  await sleep(150);
  stop();
  assert.equal(lost.length, 1);
});

test("a killed night is resumed: done jobs stay done and the hung job runs once more", async (t) => {
  const dir = project(t, ["a", "b", "c"]);
  const child = path.join(import.meta.dirname, "fixtures", "night-child.ts");
  const read = () => (existsSync(path.join(dir, "calls.txt")) ? calls(dir) : []);

  const first = spawn(process.execPath, [child, dir, "b"], { stdio: "ignore" });
  t.after(() => first.kill("SIGKILL"));
  const exited = once(first, "exit");
  for (const limit = Date.now() + 600_000; !read().includes("b"); await sleep(50)) {
    assert.ok(Date.now() < limit && first.exitCode === null, "the first night never reached job b");
  }
  first.kill("SIGKILL");
  await exited;

  const second = spawn(process.execPath, [child, dir], { stdio: "inherit", timeout: 600_000 });
  const [code] = await once(second, "exit");
  assert.equal(code, 0);
  assert.deepEqual(read().sort(), ["a", "b", "b", "c"]);

  const [date] = listNights(path.join(dir, "runs"));
  assert.match(logOf(dir, date), new RegExp(`restart: 1 done, 1 queued, 1 leased \\(stale, held by pid ${first.pid}\\)`));
  assert.match(logOf(dir, date), /lease expired on mutate-unit b: queued again/);
});

test("mutate-unit saves the report and score and enqueues each survivor once", async (t) => {
  const dir = project(t, ["duration"]);
  const strykerBin = path.join(dir, "stryker.cjs");
  writeFileSync(
    strykerBin,
    `const fs = require('node:fs'); const config = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
     fs.copyFileSync(${JSON.stringify(fixtureReport)}, config.jsonReporter.fileName);`,
  );
  const handler = mutateUnitJob({ strykerBin });
  await night(dir, {
    now: () => ONE_AM,
    prepare: async ({ targetDir }) => void mkdirSync(targetDir, { recursive: true }),
    handlers: {
      // Running it twice stands for a job that was killed after enqueuing.
      "mutate-unit": async (item, context) => {
        await handler(item, context);
        return handler(item, context);
      },
    },
  });
  const scores = JSON.parse(readFileSync(path.join(nightDir(dir), "scores.json"), "utf8"));
  assert.equal(scores.duration.baseline.survived, 36);
  assert.ok(existsSync(path.join(nightDir(dir), "stryker", "duration.json")));
  assert.deepEqual(countJobs(allJobs(nightDir(dir)))["kill-mutant"], { queued: 36 });
  assert.match(logOf(dir), /mutator {2}duration: 308 mutants, 36 survived \(score 88\.3%\)/);
  assert.match(logOf(dir), /36 kill-mutant job\(s\) left queued/);

  let out = "";
  assert.equal(await run(["status"], { out: (text) => (out += text), err: () => {} }, dir), 0);
  assert.match(out, /Night 2026-12-23/);
  assert.match(out, /kill-mutant +36 queued/);
  assert.match(out, /Current job: none/);
  assert.match(out, /Money spent: \$0\.00 of \$5\.00/);
});

test("preparing the target clones it, makes the night branch, installs and tidies", async (t) => {
  const dir = project(t, ["a"]);
  const origin = path.join(dir, "origin");
  mkdirSync(origin);
  await git(origin, ["init", "--quiet", "--initial-branch=dev"]);
  writeFileSync(path.join(origin, "install.js"), "require('node:fs').mkdirSync('node_modules/@stryker-mutator/core', { recursive: true });");
  await git(origin, ["add", "install.js"]);
  await git(origin, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "first"]);

  const config = projectConfig(dir);
  config.target = { ...config.target, repo: origin, install: "node install.js" };
  const targetDir = path.join(dir, "work", "target");
  const context = { config, night: "2026-12-23", targetDir } as NightContext;
  await prepareTarget(context);
  mkdirSync(path.join(targetDir, ".stryker-tmp"));
  await prepareTarget(context);
  assert.equal((await git(targetDir, ["branch", "--show-current"])).trim(), "graveyard/night-2026-12-23");
  assert.equal(existsSync(path.join(targetDir, ".stryker-tmp")), false);

  config.target.install = "node missing.js";
  await assert.rejects(prepareTarget(context), /node missing\.js failed \(exit 1\)/);
});
