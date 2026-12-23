// What the first real night showed. SPEC.md sections 6, 7, 10, 12 and 17. No network, no real model
// and no real Stryker.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { functionModel, type ScriptedModel } from "@future-agi/omega-core/testing";
import { firstFailingTest } from "../src/engines/stryker.ts";
import { killMutantJob, type KillMutantOptions } from "../src/jobs/killMutant.ts";
import { mutateUnitJob } from "../src/jobs/mutateUnit.ts";
import { createNightLog } from "../src/log.ts";
import { listNights, runNight, type NightContext } from "../src/night.ts";
import { countJobs, enqueueKillMutant, jobLabel, openQueue } from "../src/queue.ts";
import { writeMorningReport } from "../src/report/morningReport.ts";
import { git, status } from "../src/tools/git.ts";
import { mutantKey, type Mutant } from "../src/tools/stryker.ts";
import { goodTest, graveyardFile, makeTarget, mutant, triageReply, unit } from "./fixtures/kill-project.ts";
import { allJobs, projectConfig } from "./fixtures/night-project.ts";

/** `a + b` of the fixture's source, so that applying it changes what add returns. */
const survivor: Mutant = { ...mutant, location: { start: { line: 1, column: 43 }, end: { line: 1, column: 48 } } };
const earlier = goodTest.replace("add returns the sum", "add of two numbers");

/** Calls `meddle`, writes the test once, then stops. */
function writer(meddle: () => void = () => {}, code = goodTest): ScriptedModel {
  let calls = 0;
  return functionModel({
    id: "writer-model",
    respond: () => {
      if (calls++ > 0) return "done";
      meddle();
      return { content: "", toolCalls: [{ id: "w", name: "add_graveyard_test", arguments: { code } }] };
    },
  }) as ScriptedModel;
}

const triage = (verdict = "killable") => functionModel({ id: "triage-model", respond: () => triageReply(verdict) });

async function setup(t: TestContext) {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const targetDir = path.join(dir, "work", "target");
  const nightDir = path.join(dir, "runs", "2026-12-23");
  const queue = openQueue(nightDir);
  const config = projectConfig(dir);
  config.writer = "omega";
  const context: NightContext = {
    config,
    night: "2026-12-23",
    nightDir,
    targetDir,
    queue,
    log: createNightLog(nightDir),
    spend: () => {},
    budgetUsd: 5,
  };
  enqueueKillMutant(queue, unit, survivor, "normal");
  const run = (options: KillMutantOptions) =>
    killMutantJob({ runMutant: async () => "Killed", triageModel: triage(), ...options })(queue.list()[0]!, context);
  const log = () => readFileSync(path.join(nightDir, "night-shift.log"), "utf8");
  const commits = async () => Number(await git(targetDir, ["rev-list", "--count", "HEAD"]));
  /** A test of another mutant, committed since the unit was scanned. */
  const commitEarlier = async () => {
    writeFileSync(path.join(targetDir, graveyardFile), earlier);
    await git(targetDir, ["add", "test"]);
    await git(targetDir, ["commit", "--quiet", "-m", "an earlier kill"]);
  };
  return { dir, targetDir, nightDir, config, queue, run, log, commits, commitEarlier };
}

const EARLIER_NAME = "graveyard: ArithmeticOperator at L1 add of two numbers";

test("a mutant a committed graveyard test already kills needs no writer and no commit", async (t) => {
  const { targetDir, run, log, commits, commitEarlier } = await setup(t);
  await commitEarlier();
  const unused = writer();
  const result = await run({ writerModel: unused });

  assert.deepEqual([result?.verdict, result?.by, result?.commit], ["killed", [EARLIER_NAME], undefined]);
  assert.equal(unused.calls, 0);
  assert.equal(await commits(), 2);
  assert.ok(log().includes(`already killed by tonight's tests: ${EARLIER_NAME}`));
  assert.deepEqual(await status(targetDir), []);
  assert.match(readFileSync(path.join(targetDir, unit.source), "utf8"), /a \+ b/);
});

test("the report shows an earlier test's kill with the test, and counts no new test", async (t) => {
  const { nightDir, config, queue, run, commitEarlier } = await setup(t);
  await commitEarlier();
  const result = await run({ writerModel: writer() });
  queue.complete(queue.lease("w")!.leaseId, { result: result! });
  const report = readFileSync(writeMorningReport(nightDir, config).markdown, "utf8");
  assert.match(report, /Mutants killed: 1[\s\S]*Tests added: 0/);
  assert.match(report, /\| 1:43 \| ArithmeticOperator \| already killed by tonight's tests \| graveyard: .*two numbers \|/);
});

test("one that survives the committed tests goes on to the writer", async (t) => {
  const { run, commits, commitEarlier } = await setup(t);
  await commitEarlier();
  let runs = 0;
  // Only the new test: the committed file already declares what it uses.
  const added = 'test("graveyard: ArithmeticOperator at L1 adds two and three", () => expect(add(2, 3)).toBe(5));\n';
  const next = writer(undefined, added);
  const result = await run({ writerModel: next, runMutant: async () => (runs++ === 0 ? "Survived" : "Killed") });
  assert.equal(result?.verdict, "killed");
  assert.ok(next.calls > 0);
  assert.equal(runs, 2);
  assert.equal(await commits(), 3);
});

for (const cases of [3, 10]) {
  const expected = cases < 10 ? "gets one more round, then a test" : "is accepted";
  test(`an equivalent verdict on ${cases} probe cases ${expected}`, async (t) => {
    const { config, run, log } = await setup(t);
    config.witness = { rounds: 1, timeoutMs: 60_000, minCases: 10 };
    // Every case gives the same on a + b and on a - b.
    const probes = {
      imports: ['const { add } = require("../src/math.js");'],
      cases: Array.from({ length: cases }, (_, i) => ({ name: `c${i}`, code: `add(${i}, 0)` })),
    };
    let rounds = 0;
    const prober = functionModel({
      id: "prober-model",
      // The second round adds too few to be enough.
      respond: () => JSON.stringify(rounds++ === 0 ? probes : { ...probes, cases: probes.cases.slice(0, 1) }),
    });
    const next = writer();
    const result = await run({ proberModel: prober, triageModel: triage("equivalent"), writerModel: next });
    if (cases < 10) {
      assert.equal(rounds, 2);
      assert.equal(result?.verdict, "killed");
      assert.match(JSON.stringify(next.requests[0]!.messages), /without enough evidence: it is equivalent/);
      assert.ok(log().includes("not enough evidence for equivalent (4 probe cases); trying to write a test"));
    } else {
      assert.equal(rounds, 1);
      assert.equal(result?.verdict, "equivalent");
      assert.equal(next.calls, 0);
    }
  });
}

test("a unit whose own tests fail is dead on the first try, with the test's name", async (t) => {
  const { dir } = await setup(t);
  rmSync(path.join(dir, "runs"), { recursive: true, force: true });
  // Recorded from the first real night.
  const sample = path.join(import.meta.dirname, "fixtures", "stryker-initial-failure.txt");
  const bin = path.join(dir, "stryker.cjs");
  writeFileSync(
    bin,
    `const fs = require("fs"); fs.appendFileSync(__dirname + "/runs.txt", "x");
     process.stdout.write(fs.readFileSync(${JSON.stringify(sample)}, "utf8")); process.exitCode = 1;`,
  );
  await runNight({
    config: projectConfig(dir),
    handlers: { "mutate-unit": mutateUnitJob({ strykerBin: bin }) },
    prepare: async () => {},
  });
  const nightDir = path.join(dir, "runs", listNights(path.join(dir, "runs"))[0]!);
  assert.equal(readFileSync(path.join(dir, "runs.txt"), "utf8"), "x");
  assert.deepEqual(countJobs(allJobs(nightDir))["mutate-unit"], { dead: 1 });
  const name = "DST edge cases vs moment › parses the fall-back overlap the same way as moment";
  assert.equal(allJobs(nightDir).list()[0]!.lastError, `its own tests fail on this machine: ${name}`);
  assert.match(readFileSync(path.join(nightDir, "night-shift.log"), "utf8"), /gave up, needs you\): its own tests fail/);
});

test("the first failing test is read from other runners too", () => {
  assert.equal(firstFailingTest("✖ adds (1.2ms)\n"), "adds");
  assert.equal(firstFailingTest("FAILED tests/test_a.py::test_b - assert 1"), "tests/test_a.py::test_b");
  assert.equal(firstFailingTest("  1) adds\n"), "adds");
  assert.equal(firstFailingTest("boom"), "(the output names none)");
});

test("an untracked folder and a link the writer leaves are removed, and the test is verified", async (t) => {
  const { dir, targetDir, run, log } = await setup(t);
  const outside = path.join(dir, "outside");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "keep.txt"), "mine");
  const leave = () => {
    mkdirSync(path.join(targetDir, "mutant-tmp", "src"), { recursive: true });
    writeFileSync(path.join(targetDir, "mutant-tmp", "src", "math.js"), "copy");
    symlinkSync(outside, path.join(targetDir, "mutant-tmp", "deep"), "junction");
    symlinkSync(outside, path.join(targetDir, "test", "linked"), "junction");
  };
  const result = await run({ writerModel: writer(leave) });

  assert.equal(result?.verdict, "killed");
  assert.match(log(), /removed 2 scratch path\(s\) the writer left/);
  assert.equal(existsSync(path.join(targetDir, "mutant-tmp")), false);
  assert.equal(readdirSync(path.join(targetDir, "test")).includes("linked"), false);
  assert.equal(readFileSync(path.join(outside, "keep.txt"), "utf8"), "mine");
  assert.deepEqual(await status(targetDir), []);
});

test("a writer that adds nothing fails with its answer in the reason", async (t) => {
  const { run } = await setup(t);
  const silent = functionModel({ id: "writer-model", respond: () => `No test can catch this:\n${"x".repeat(400)}` });
  await assert.rejects(run({ writerModel: silent }), (error: Error) => {
    assert.match(error.message, /^writer added no test: No test can catch this: x+$/);
    assert.equal(error.message.length, "writer added no test: ".length + 300);
    return true;
  });
});

test("two mutants on one line get different labels", async (t) => {
  const { queue } = await setup(t);
  const other = { ...survivor, location: { start: { line: 1, column: 50 }, end: { line: 1, column: 51 } } };
  assert.notEqual(mutantKey(other), mutantKey(survivor));
  enqueueKillMutant(queue, unit, other, "normal");
  assert.deepEqual(queue.list().map(jobLabel), ["math ArithmeticOperator at L1:43", "math ArithmeticOperator at L1:50"]);
});
