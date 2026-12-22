// Disk space: refusing, wrapping up, stopping and tidying. SPEC.md section 8. statfs is faked.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { JsonObject } from "@future-agi/omega-core";
import { run } from "../src/cli.ts";
import { validateConfig } from "../src/config.ts";
import { checkDisk, DiskError, type Statfs } from "../src/disk.ts";
import { killMutantJob } from "../src/jobs/killMutant.ts";
import { mutateUnitJob } from "../src/jobs/mutateUnit.ts";
import { rescoreUnitJob } from "../src/jobs/rescoreUnit.ts";
import { createNightLog } from "../src/log.ts";
import { listNights, runNight, type Handlers, type NightContext } from "../src/night.ts";
import { countJobs, enqueueKillMutant, enqueueMutateUnit, enqueueRescoreUnit, openQueue } from "../src/queue.ts";
import { writeMorningReport } from "../src/report/morningReport.ts";
import { runUnit } from "../src/tools/stryker.ts";
import { makeTarget, mutant, triageModel, unit, writerModel } from "./fixtures/kill-project.ts";
import { makeProject, projectConfig } from "./fixtures/night-project.ts";
import { allJobs } from "./fixtures/night-project.ts";

const faked = (freeMb: () => number): Statfs => async () => ({ bavail: freeMb(), bsize: 1024 * 1024 });

/** A project with the default limits, which can never clone or reach anything. */
function project(t: TestContext): string {
  const dir = makeProject(["math"]);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = path.join(dir, "graveyard.config.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  delete config.disk;
  delete config.sonar;
  config.writer = "omega";
  config.target.repo = path.join(dir, "no-such-repo");
  writeFileSync(file, JSON.stringify(config));
  return dir;
}

async function call(dir: string, statfs: Statfs, ...argv: string[]) {
  let out = "";
  let err = "";
  const code = await run(argv, { out: (text) => (out += `${text}\n`), err: (text) => (err += text) }, dir, statfs);
  return { code, out, err };
}

test("the limits are optional positive integers, stop below min", async (t) => {
  const dir = project(t);
  const config = projectConfig(dir);
  for (const [free, level] of [[1024, "ok"], [1023, "low"], [256, "low"], [255, "full"]] as const) {
    assert.equal((await checkDisk(config, faked(() => free))).level, level, String(free));
  }
  const raw = JSON.parse(readFileSync(path.join(dir, "graveyard.config.json"), "utf8"));
  assert.equal(validateConfig(raw).disk, undefined);
  assert.deepEqual(validateConfig({ ...raw, disk: { minFreeMb: 500 } }).disk, { minFreeMb: 500, stopFreeMb: 256 });
  for (const disk of [{ minFreeMb: 0 }, { stopFreeMb: 1.5 }, { minFreeMb: 100, stopFreeMb: 100 }, { minFreeMb: 200 }]) {
    assert.throws(() => validateConfig({ ...raw, disk }), /disk\./, JSON.stringify(disk));
  }
});

test("below the minimum a night refuses to start, with exit code 3 and nothing written", async (t) => {
  const dir = project(t);
  const result = await call(dir, faked(() => 800), "night");
  assert.equal(result.code, 3, result.err);
  assert.match(result.err, /disk almost full: 800 MB free on .+, stopped; free space and run night again/);
  await assert.rejects(runNight({ config: projectConfig(dir), handlers: {}, statfs: faked(() => 1023) }), DiskError);
  assert.equal(existsSync(path.join(dir, "runs")), false);
});

/** A night whose free space drops to `after` during its first kill-mutant job. */
async function dropDuringNight(t: TestContext, after: number) {
  const dir = project(t);
  let free = 5000;
  const ran: string[] = [];
  const handlers: Handlers = {
    "mutate-unit": async (item, { queue }) => {
      for (const replacement of ["a", "b", "c"]) enqueueKillMutant(queue, unit, { ...mutant, replacement }, item.priority);
    },
    "kill-mutant": async (): Promise<JsonObject> => {
      ran.push("kill");
      free = after;
      return { verdict: "killed", commit: "abc" };
    },
    "rescore-unit": async () => void ran.push("rescore"),
  };
  const result = await runNight({
    config: projectConfig(dir),
    handlers,
    statfs: faked(() => free),
    prepare: async () => {},
    finish: async ({ nightDir, config }) => {
      ran.push("finish");
      writeMorningReport(nightDir, config);
    },
  });
  const nightDir = path.join(dir, "runs", listNights(path.join(dir, "runs"))[0]!);
  const read = (file: string) => readFileSync(path.join(nightDir, file), "utf8");
  const kills = countJobs(allJobs(nightDir))["kill-mutant"];
  return { result, ran, nightDir, read, kills };
}

test("below the minimum a night leases no more, rescores, writes the report and says why", async (t) => {
  const { result, ran, read, kills } = await dropDuringNight(t, 900);
  assert.equal(result, "finished");
  assert.deepEqual(ran, ["kill", "rescore", "finish"]);
  assert.deepEqual(kills, { done: 1, queued: 2 });
  assert.equal(read("night-shift.log").match(/disk low: 900 MB free on .+, wrapping up/g)?.length, 1);
  assert.match(read("morning-report.md"), /## Needs you[\s\S]*disk low: 900 MB free on [\s\S]*## How to check/);
});

test("below the stop limit a night stops after the step, with no wrap-up and no report", async (t) => {
  const { result, ran, nightDir, read, kills } = await dropDuringNight(t, 200);
  assert.equal(result, "stopped");
  assert.deepEqual(ran, ["kill"]);
  assert.deepEqual(kills, { done: 1, queued: 2 });
  assert.match(read("night-shift.log"), /disk almost full: 200 MB free on .+, stopped; free space and run night again/);
  assert.equal(existsSync(path.join(nightDir, "morning-report.md")), false);
  assert.equal(JSON.parse(read("night.json")).finishedAt, undefined);
});

/** A stand-in for Stryker that leaves a sandbox behind, then writes an empty report or fails. */
function fakeStryker(dir: string, fails = false): string {
  const bin = path.join(dir, fails ? "failing.cjs" : "stryker.cjs");
  writeFileSync(
    bin,
    `const fs = require('node:fs'); const c = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
     fs.mkdirSync('.stryker-tmp/sandbox-1', { recursive: true });
     ${fails ? "process.exit(1);" : "fs.writeFileSync(c.jsonReporter.fileName, JSON.stringify({ files: {} }));"}`,
  );
  return bin;
}

test("the Stryker sandbox is removed after a unit, also when the run fails", async (t) => {
  const dir = project(t);
  const options = {
    targetDir: dir,
    configPath: path.join(dir, "c.json"),
    reportPath: path.join(dir, "r.json"),
    testCommand: "node {tests}",
    concurrency: 1,
    mutantTimeoutMs: 1000,
    runTimeoutMs: 30_000,
    source: "a.js",
    tests: ["a.test.js"],
  };
  await runUnit({ ...options, strykerBin: fakeStryker(dir) });
  assert.equal(existsSync(path.join(dir, ".stryker-tmp")), false);
  await assert.rejects(runUnit({ ...options, strykerBin: fakeStryker(dir, true) }), /Stryker failed/);
  assert.equal(existsSync(path.join(dir, ".stryker-tmp")), false);
});

test("only the last JSON report of a unit is kept", async (t) => {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const nightDir = path.join(dir, "runs", "n");
  mkdirSync(nightDir, { recursive: true });
  const queue = openQueue(nightDir);
  const config = projectConfig(dir);
  config.writer = "omega";
  const context: NightContext = {
    config,
    night: "n",
    nightDir,
    targetDir: path.join(dir, "work", "target"),
    queue,
    log: createNightLog(nightDir),
    spend: () => {},
    budgetUsd: 5,
  };
  const strykerBin = fakeStryker(dir);
  enqueueMutateUnit(queue, unit, "normal");
  enqueueRescoreUnit(queue, unit);
  enqueueKillMutant(queue, unit, mutant, "normal");
  const item = (kind: string) => queue.list({ kind })[0]!;
  await mutateUnitJob({ strykerBin })(item("mutate-unit"), context);
  const reports: string[] = [];
  const kill = killMutantJob({
    triageModel: triageModel(),
    writerModel: writerModel(),
    runMutant: async (options) => {
      reports.push(path.relative(nightDir, options.reportPath));
      return "Killed";
    },
  });
  await kill(item("kill-mutant"), context);
  await rescoreUnitJob({ strykerBin })(item("rescore-unit"), context);

  assert.deepEqual(reports, [path.join("stryker", "math.json")]);
  const kept = readdirSync(path.join(nightDir, "stryker")).filter((name) => !name.endsWith(".config.json"));
  assert.deepEqual(kept, ["math.json"]);
});

test("plan and status print the free space on both drives", async (t) => {
  const dir = project(t);
  const expected = /Free space for runs: 4321 MB on .+\nFree space for work\/target: 4321 MB on /;
  for (const command of ["plan", "status"]) {
    const result = await call(dir, faked(() => 4321), command);
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, expected, command);
  }
  mkdirSync(path.join(dir, "runs", "2026-12-23"), { recursive: true });
  assert.match((await call(dir, faked(() => 4321), "status")).out, expected);
});
