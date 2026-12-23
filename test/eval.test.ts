// Evaluation: metrics, the flake sweep and the ablation. SPEC.md section 23. No network, no real
// model and no real Stryker.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { functionModel } from "@future-agi/omega-core/testing";
import { updateWriterRecord } from "../src/agents/ladder.ts";
import { run } from "../src/cli.ts";
import { runAblation, sampleMutants, type AblationOptions } from "../src/eval/ablation.ts";
import { sweepFlaky } from "../src/eval/flakeSweep.ts";
import { computeMetrics, writeResults } from "../src/eval/metrics.ts";
import { enqueueKillMutant, openQueue } from "../src/queue.ts";
import { writeMorningReport } from "../src/report/morningReport.ts";
import { git, status } from "../src/tools/git.ts";
import { writeEvidence } from "../src/tools/probe.ts";
import { mutantKey, type Mutant } from "../src/tools/stryker.ts";
import { goodTest, makeTarget, mutant, triageReply, unit } from "./fixtures/kill-project.ts";
import { makeProject, projectConfig } from "./fixtures/night-project.ts";

const NIGHT = "2026-12-23";
const BRANCH = "graveyard/night-2026-12-23";
const MINUTE = 60_000;
const statfs = async () => ({ bavail: 2048, bsize: 1024 * 1024 });

function temporary(t: TestContext, dir: string) {
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test("metrics of a fixture night", (t) => {
  const dir = temporary(t, makeProject(["a", "b"]));
  const nightDir = path.join(dir, "runs", NIGHT);
  mkdirSync(nightDir, { recursive: true });
  const unitA = { name: "a", source: "src/a.js", tests: ["test/a.test.js"] };
  const mutants = [1, 2, 3, 4, 5, 6, 7].map((n): Mutant => ({ ...mutant, file: unitA.source, replacement: `${n}` }));
  const [m1, m2, m3, m4, m5, m6] = mutants.map(mutantKey) as [string, string, string, string, string, string];

  let time = Date.parse("2026-12-23T01:00:00Z");
  const queue = openQueue(nightDir, { now: () => time, leaseMs: 24 * 60 * MINUTE });
  for (const each of mutants) enqueueKillMutant(queue, unitA, each, "normal");
  const work = (key: string, minutes: number, end: (leaseId: string) => void, sleepMinutes = 0) => {
    time += MINUTE;
    const { leaseId } = queue.lease("w", { idempotencyKey: key })!;
    for (let i = 0; i < minutes; i++) {
      time += MINUTE;
      queue.renewLease(leaseId);
    }
    if (sleepMinutes > 0) {
      time += sleepMinutes * MINUTE;
      queue.renewLease(leaseId);
    }
    end(leaseId);
  };
  const done = (verdict: string) => (id: string) => void queue.complete(id, { result: { verdict, commit: "c" } });
  const fail = (id: string) => void queue.fail(id, "boom", { retryInMs: 1 });
  work(m1, 10, done("killed"), 240);
  work(m2, 2, fail);
  work(m2, 4, done("killed"));
  work(m3, 20, done("killed"));
  work(m4, 1, done("equivalent"));
  work(m5, 1, done("equivalent"));
  for (let i = 0; i < 3; i++) work(m6, 1, fail);
  queue.close?.();

  updateWriterRecord(nightDir, m1, { writer: "tirion", addUsd: 0.9, addCoveredUsd: 0.9 });
  updateWriterRecord(nightDir, m2, { writer: "omega:writerStrong" });
  updateWriterRecord(nightDir, m3, { writer: "omega:writer" });
  writeEvidence(nightDir, m1, { witness: { case: "a()", original: 1, mutant: 2 }, cases: 3 });
  writeEvidence(nightDir, m4, { cases: 12 });
  writeFileSync(path.join(nightDir, "spend.jsonl"), '{"usd":0.6}\n');
  const line = (message: string, detail?: object) => JSON.stringify({ time: "2026-12-23T02:00:00.000Z", message, detail });
  writeFileSync(
    path.join(nightDir, "events.jsonl"),
    [
      line("attempt 1 for a X at L1: writer omega:writer", { key: m2, writer: "omega:writer" }),
      line("attempt 1 for a X at L1: writer omega:writer", { key: m6, writer: "omega:writer" }),
      line("restart: 1 done, 6 queued, 0 leased"),
      line("picked up again from step 6 of 8 (verify) for a X at L1"),
      '{"torn',
    ].join("\n"),
  );
  const score = (total: number, killed: number, value: number) =>
    ({ total, killed, timeout: 0, survived: total - killed, noCoverage: 0, score: value });
  writeFileSync(
    path.join(nightDir, "scores.json"),
    JSON.stringify({
      a: { source: "src/a.js", baseline: score(100, 80, 80), after: score(100, 82, 82) },
      b: { source: "src/b.js", baseline: score(50, 25, 50) },
    }),
  );

  const rate = (tried: number, killed: number) => ({ tried, killed, rate: killed / tried });
  assert.deepEqual(computeMetrics(nightDir), {
    survivors: 7,
    killed: 3,
    equivalent: { withEvidence: 1, withoutEvidence: 1 },
    dead: 1,
    notFinished: 1,
    firstAttempt: {
      overall: rate(4, 2),
      byWriter: { "omega:writer": rate(3, 1), tirion: rate(1, 1) },
      withWitness: rate(1, 1),
      withoutWitness: rate(3, 1),
    },
    medianMinutesPerKill: 10,
    usd: { total: 1.5, perKill: 0.5 },
    score: {
      units: { a: { before: 80, after: 82 }, b: { before: 50, after: 50 } },
      overall: { before: 70, after: (100 * 107) / 150 },
    },
    restarts: [{ time: "2026-12-23T02:00:00.000Z", resumed: ["step 6 of 8 (verify) for a X at L1"] }],
    flaky: null,
  });

  const report = () => readFileSync(writeMorningReport(nightDir, projectConfig(dir)).markdown, "utf8");
  assert.match(report(), /## Metrics[\s\S]*\| Median minutes per kill \| 10\.0 \|[\s\S]*not checked \(run eval\)/);

  const flaky = { file: "test/a.graveyard.test.js", test: "graveyard: x", env: { TZ: "UTC" }, failures: 1, runs: 10 };
  writeFileSync(path.join(nightDir, "flake.json"), JSON.stringify({ files: [flaky.file], flaky: [flaky] }));
  assert.match(report(), /Flaky tests \(they[\s\S]*graveyard: x failed 1 of 10 runs under TZ=UTC[\s\S]*\| Flaky tests \| 1 \|/);
  const files = writeResults(nightDir, [{ dir: nightDir }]);
  assert.equal(JSON.parse(readFileSync(files.metrics, "utf8")).killed, 3);
  const results = readFileSync(files.results, "utf8");
  assert.match(results, /\| Killed \| 3 \|[\s\S]*\| overall \| 70\.0% \| 71\.3% \|[\s\S]*## Flaky tests[\s\S]*failed 1 of 10/);
  writeResults(nightDir, [{ name: "one", dir: nightDir }]);
  assert.equal(JSON.parse(readFileSync(files.metrics, "utf8")).targets.one.killed, 3);
  assert.match(readFileSync(files.results, "utf8"), /## one[\s\S]*### Mutation score/);
});

/** A target with an installed package and a graveyard file committed on the night branch. */
async function target(t: TestContext, graveyard: string) {
  const dir = temporary(t, await makeTarget());
  const targetDir = path.join(dir, "work", "target");
  const file = path.join(dir, "graveyard.config.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.target.graveyardFile = "{testDir}/{name}.graveyard.test.js";
  raw.target.verifyEnv = [{ COUNT_FILE: path.join(dir, "count") }];
  raw.units = [unit];
  writeFileSync(file, JSON.stringify(raw));
  mkdirSync(path.join(targetDir, "node_modules", "pkg"), { recursive: true });
  writeFileSync(path.join(targetDir, "node_modules", "pkg", "index.js"), "");
  await git(targetDir, ["switch", "--quiet", "-c", BRANCH]);
  writeFileSync(path.join(targetDir, "test", "math.graveyard.test.js"), graveyard);
  await git(targetDir, ["add", "test"]);
  await git(targetDir, ["commit", "--quiet", "-m", "a test of the night"]);
  await git(targetDir, ["switch", "--quiet", "main"]);
  const refs = () => git(targetDir, ["for-each-ref"]);
  /** Nothing is left of a scratch worktree, and what it linked to is still there. */
  const untouched = async (suffix: string, before: string) => {
    assert.equal(await refs(), before);
    assert.equal(existsSync(`${targetDir}-${suffix}`), false);
    assert.ok(existsSync(path.join(targetDir, "node_modules", "pkg", "index.js")));
  };
  return { dir, targetDir, refs, untouched, config: projectConfig(dir), nightDir: path.join(dir, "runs", NIGHT) };
}

/** The second test fails on the fourth run only. */
const WOBBLY = `const fs = require("node:fs");
const file = process.env.COUNT_FILE;
const count = fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) + 1 : 1;
fs.writeFileSync(file, String(count));
const test = (name, run) => {
  try {
    run();
    console.log("\u2713 " + name);
  } catch {
    console.log("\u2715 " + name + " (3 ms)");
    process.exitCode = 1;
  }
};
test("graveyard: steady at L1 adds", () => {});
test("graveyard: wobbles at L1 adds", () => { if (count === 4) throw new Error(); });
`;

test("the flake sweep marks a test that fails once in ten runs", async (t) => {
  const { dir, config, refs, untouched } = await target(t, WOBBLY);
  const before = await refs();
  const found = await sweepFlaky({ config, ref: BRANCH });
  const file = "test/math.graveyard.test.js";
  assert.deepEqual(found, {
    files: [file],
    flaky: [{ file, test: "graveyard: wobbles at L1 adds", env: config.target.verifyEnv[0], failures: 1, runs: 10 }],
  });
  assert.equal(readFileSync(path.join(dir, "count"), "utf8"), "10");
  await untouched("eval", before);
});

test("a failure whose output names no test marks the file", async (t) => {
  const { config } = await target(t, 'test("graveyard: x at L1 y", () => {});\n');
  const found = await sweepFlaky({ config, ref: BRANCH, runs: 2 });
  assert.deepEqual([found.flaky[0]!.test, found.flaky[0]!.failures], [null, 2]);
});

/** `a + b` of the fixture's source, replaced. */
const at = (replacement: string): Mutant => ({
  ...mutant,
  replacement,
  location: { start: { line: 1, column: 43 }, end: { line: 1, column: 48 } },
});

test("the sample depends on the seed alone", () => {
  const all = Array.from({ length: 30 }, (_, i) => ({ key: `k${i}` }));
  const drawn = sampleMutants(all, 5, 7);
  assert.equal(drawn.length, 5);
  assert.deepEqual(sampleMutants([...all].reverse(), 5, 7), drawn);
  assert.notDeepEqual(sampleMutants(all, 5, 8), drawn);
});

test("the ablation runs the same sample both ways and never touches the night branch", async (t) => {
  const { config, nightDir, targetDir, refs, untouched } = await target(t, "// the night's test\n");
  mkdirSync(nightDir, { recursive: true });
  const queue = openQueue(nightDir);
  for (const each of ["a - b", "a * b", "a / b"]) enqueueKillMutant(queue, unit, at(each), "normal");
  queue.close?.();

  const writerTasks: string[] = [];
  const writer = functionModel({
    id: "writer-model",
    respond: (request) => {
      if (request.messages.some((message) => message.role === "tool")) return "done";
      writerTasks.push(JSON.stringify(request.messages));
      return { content: "", toolCalls: [{ id: "w", name: "add_graveyard_test", arguments: { code: goodTest } }] };
    },
  });
  const probe = { imports: ['const { add } = require("../src/math.js");'], cases: [{ name: "sum", code: "add(2, 3)" }] };
  const prober = functionModel({ id: "prober-model", respond: () => JSON.stringify(probe) });
  const triage = functionModel({ id: "triage-model", respond: () => triageReply("killable") });
  const options: AblationOptions = {
    config,
    night: NIGHT,
    nightDir,
    folders: [{ dir: nightDir, config }],
    sample: 2,
    seed: 3,
    statfs,
    job: { proberModel: prober, triageModel: triage, writerModel: writer, runMutant: async () => "Killed" },
  };
  const before = await refs();
  const first = await runAblation(options);

  assert.equal(first.stopped, undefined);
  assert.equal(first.runs.length, 2);
  assert.deepEqual(first.runs[0]!.withWitness, { verdict: "killed", attempts: 1 });
  assert.deepEqual(first.summary.withoutWitness, {
    mutants: 2,
    killed: 2,
    equivalent: 0,
    dead: 0,
    firstAttempt: { tried: 2, killed: 2, rate: 1 },
    meanAttempts: 1,
  });
  // One probe round per mutant, in one arm only; only that arm's writer hears of a witness.
  assert.equal(prober.calls, 2);
  assert.deepEqual(writerTasks.map((task) => task.includes("Witness:")), [true, false, true, false]);
  await untouched("ablation", before);
  assert.deepEqual(await status(targetDir), []);

  const again = await runAblation(options);
  assert.deepEqual(again.runs.map((each) => each.key), first.runs.map((each) => each.key));
  writeResults(nightDir, [{ dir: nightDir }]);
  assert.match(readFileSync(path.join(nightDir, "results.md"), "utf8"), /## Ablation[\s\S]*2 of 2 sampled[\s\S]*with witness \| 2 \| 2/);

  // A spent budget or a model out for the day ends it, and counts no half-run mutant.
  assert.match((await runAblation({ ...options, budgetUsd: 0 })).stopped!, /budget/);
  const spent = functionModel({
    id: "writer-model",
    respond: () => {
      throw new Error('429 RESOURCE_EXHAUSTED {"retryDelay": "86400s"}');
    },
  });
  const out = await runAblation({ ...options, job: { ...options.job, writerModel: spent } });
  assert.deepEqual([out.runs.length, out.stopped !== undefined], [0, true]);
  await untouched("ablation", before);
  await assert.rejects(runAblation({ ...options, job: {} }), /set models\.prober/);
});

test("the eval command sweeps the night branch and writes the metrics and the report", async (t) => {
  const { dir, nightDir, refs, untouched } = await target(t, WOBBLY);
  mkdirSync(nightDir, { recursive: true });
  const before = await refs();
  const out: string[] = [];
  const output = { out: (text: string) => out.push(text), err: (text: string) => out.push(text) };
  const go = (...argv: string[]) => run(argv, output, dir, statfs);

  assert.equal(await go("eval", "--night", NIGHT), 0);
  assert.equal(JSON.parse(readFileSync(path.join(nightDir, "metrics.json"), "utf8")).flaky.flaky.length, 1);
  assert.ok(existsSync(path.join(nightDir, "results.md")));
  assert.match(readFileSync(path.join(nightDir, "morning-report.md"), "utf8"), /wobbles at L1 adds failed 1 of 10/);
  await untouched("eval", before);

  assert.equal(await go("eval", "--night", "none"), 1);
  assert.equal(await go("eval", "ablation", "--sample", "0"), 2);
  assert.equal(await go("eval", "ablation", "--night", NIGHT), 1);
  assert.match(out.join("\n"), /set models\.prober/);
});
