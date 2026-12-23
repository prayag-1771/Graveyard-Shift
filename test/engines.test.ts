// The mutation engines. SPEC.md section 24. No network, no real model and no real mutmut; the
// tests that need pytest are skipped where it is not installed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { functionModel } from "@future-agi/omega-core/testing";
import { writerTools } from "../src/agents/omegaWriter.ts";
import { validateConfig } from "../src/config.ts";
import { mutantKey, type Mutant } from "../src/engines/engine.ts";
import { excludeScratch, mutantFromDiff, mutmutEngine, parseResults, pythonOf } from "../src/engines/mutmut.ts";
import { engineFor } from "../src/engines/select.ts";
import { killMutantJob } from "../src/jobs/killMutant.ts";
import { createNightLog } from "../src/log.ts";
import type { NightContext } from "../src/night.ts";
import { enqueueKillMutant, openQueue } from "../src/queue.ts";
import { git, status } from "../src/tools/git.ts";
import { putBack } from "../src/tools/graveyardFile.ts";
import { readEvidence } from "../src/tools/probe.ts";
import { pyLint, pyParses } from "../src/tools/pythonTests.ts";
import { triageReply } from "./fixtures/kill-project.ts";
import { makeProject, projectConfig } from "./fixtures/night-project.ts";

const fixtures = path.join(import.meta.dirname, "fixtures");
const unit = { name: "calc", source: "calc/core.py", tests: ["tests/test_calc.py"] };
const graveyardFile = "tests/test_calc_graveyard.py";
const noPytest = spawnSync("python", ["-c", "import pytest"]).status === 0 ? false : "pytest is not installed";

async function setup(t: TestContext) {
  const dir = makeProject(["calc"]);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = path.join(dir, "graveyard.config.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.target = { ...raw.target, dir: "work/target", engine: "mutmut", testCommand: "python -m pytest {tests}" };
  // pytest loads every plugin installed on the machine; the fixture needs none of them.
  raw.target.verifyEnv = [{ TZ: "UTC", PYTEST_DISABLE_PLUGIN_AUTOLOAD: "1" }];
  delete raw.target.graveyardFile;
  raw.units = [unit];
  raw.writer = "omega";
  writeFileSync(file, JSON.stringify(raw));

  const targetDir = path.join(dir, "work", "target");
  cpSync(path.join(fixtures, "python"), targetDir, {
    recursive: true,
    filter: (from) => !/__pycache__|\.pytest_cache/.test(from),
  });
  await git(targetDir, ["init", "--quiet", "--initial-branch=main"]);
  for (const [key, value] of [["user.name", "Night Crew"], ["user.email", "crew@example.invalid"], ["core.autocrlf", "false"]]) {
    await git(targetDir, ["config", key!, value!]);
  }
  await git(targetDir, ["add", "."]);
  await git(targetDir, ["commit", "--quiet", "-m", "first"]);

  const bin = path.join(dir, "fake-mutmut.cjs");
  copyFileSync(path.join(fixtures, "fake-mutmut.cjs"), bin);
  const config = projectConfig(dir);
  const target = { dir: targetDir, config: config.target };
  const options = {
    bin,
    configPath: path.join(dir, "runs", "engine", "calc.config.json"),
    reportPath: path.join(dir, "runs", "engine", "calc.json"),
    concurrency: 2,
    mutantTimeoutMs: 60_000,
    // Generous: a child can take a minute to start on a machine that is busy with a night.
    runTimeoutMs: 600_000,
  };
  const calls = () =>
    readFileSync(path.join(dir, "calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[]; settings: string; cwd: string });
  return { dir, targetDir, config, target, options, calls };
}

test("the mutmut result parser maps every status", () => {
  const results = parseResults(readFileSync(path.join(fixtures, "mutmut-results.txt"), "utf8").replaceAll("\n", "\r\n"));
  assert.deepEqual(
    results.map((r) => r.status),
    ["Survived", "Killed", "NoCoverage", "Survived", "Timeout", "Survived", "RuntimeError", "Ignored", "Pending", "CompileError"],
  );
  assert.equal(results[3]!.name, "calc.core.xǁTillǁtake__mutmut_1");
  assert.throws(() => parseResults("a.x_b__mutmut_1: baffled"), /unknown status "baffled"/);
});

test("a diff maps onto the source, also inside a class and with a kept line between changes", () => {
  const source = readFileSync(path.join(fixtures, "python", "calc", "core.py"), "utf8").replaceAll("\r\n", "\n");
  const diff = (...rows: string[]) => ["--- a", "+++ b", "@@ -1 +1 @@", ...rows].join("\n");
  const method = mutantFromDiff(
    source,
    unit.source,
    "calc.core.xǁTillǁtake__mutmut_1",
    diff(" def take(self, amount):", "-    if amount > self.cash:", "+    if amount >= self.cash:", '         raise ValueError("not enough")'),
  );
  assert.equal(method.replacement, "        if amount >= self.cash:");
  assert.deepEqual(method.location, { start: { line: 14, column: 1 }, end: { line: 14, column: 31 } });
  const split = mutantFromDiff(
    source,
    unit.source,
    "calc.core.x_add__mutmut_2",
    diff("-def add(a, b):", "     return a + b", "+    pass"),
  );
  assert.equal(split.replacement, "    return a + b\n    pass");
  assert.throws(() => mutantFromDiff(source, unit.source, "calc.core.x_add__mutmut_3", diff("-nowhere")), /does not match/);
});

test("a Python mutant's key uses mutmut's name for the location", () => {
  const mutant: Mutant = {
    id: "calc.core.x_add__mutmut_1",
    name: "calc.core.x_add__mutmut_1",
    file: unit.source,
    mutatorName: "Mutmut",
    replacement: "    return a - b",
    location: { start: { line: 2, column: 1 }, end: { line: 2, column: 17 } },
    status: "Survived",
  };
  const hash = createHash("sha256").update(mutant.replacement).digest("hex").slice(0, 8);
  assert.equal(mutantKey(mutant), `mutant:calc/core.py:calc.core.x_add__mutmut_1:Mutmut:${hash}`);
});

test("a target picks its engine, and mutmut names the graveyard file", () => {
  const raw = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "graveyard.config.json"), "utf8"));
  delete raw.target.engine;
  assert.equal(engineFor(validateConfig(raw).target).name, "stryker");
  const target = { ...raw.target, engine: "mutmut", graveyardFile: undefined };
  const python = validateConfig({ ...raw, target });
  assert.equal(python.target.graveyardFile, "{testDir}/test_{name}_graveyard.py");
  assert.equal(engineFor(python.target).name, "mutmut");
  assert.throws(() => validateConfig({ ...raw, target: { ...target, engine: "pit" } }), /target\.engine/);
  assert.throws(() => validateConfig({ ...raw, target: { ...target, graveyardFile: "{name}.py" } }), /test_\.\.\.\.py/);
  assert.equal(pythonOf('"C:\\Py 3\\python.exe" -m pytest {tests}'), "C:\\Py 3\\python.exe");
  assert.equal(pythonOf("pytest {tests}"), "python");
});

test("a unit and then one mutant run against the stand-in, in a copy of the target", async (t) => {
  const { targetDir, target, options, calls } = await setup(t);
  const report = await mutmutEngine.runUnit(target, unit, { ...options, tests: unit.tests });
  assert.deepEqual([report.score.total, report.score.survived, report.score.killed], [3, 2, 1]);
  const add = report.mutants[0]!;
  assert.equal(add.replacement, "    return a - b");
  assert.deepEqual(calls()[0]!.args, ["run", "--max-children", "2"]);
  assert.match(calls()[0]!.settings, /source_paths=\n {4}calc\/\nonly_mutate=\n {4}calc\/core\.py/);

  const before = calls().length;
  assert.equal(await mutmutEngine.runOne(target, unit, add, graveyardFile, options), "Killed");
  const [run] = calls().slice(before);
  assert.deepEqual(run!.args, ["run", "--max-children", "2", add.name]);
  assert.match(run!.settings, /pytest_add_cli_args_test_selection=\n {4}tests\/test_calc_graveyard\.py\n/);
  // Another mutant under the same name is not this one.
  assert.equal(await mutmutEngine.runOne(target, unit, { ...add, replacement: "x" }, graveyardFile, options), undefined);

  assert.notEqual(run!.cwd, targetDir);
  assert.equal(existsSync(run!.cwd), false);
  assert.deepEqual(await status(targetDir), []);
  await mutmutEngine.applyMutant(target, add);
  assert.match(readFileSync(path.join(targetDir, unit.source), "utf8"), /def add\(a, b\):\r?\n {4}return a - b/);
});

test("add_graveyard_test and lint work on a Python graveyard file", async (t) => {
  const { targetDir } = await setup(t);
  const request = { task: "", targetDir, graveyardFile, testCommand: "python -m pytest {tests}", existingTestFile: unit.tests[0]! };
  const add = writerTools(request).find((each) => each.name === "add_graveyard_test")!;
  const block = (fn: string, name: string) => `def ${fn}():\n    """graveyard: ${name}"""\n    assert add(1, 1) == 2\n`;
  await add.execute({ code: `from calc.core import add\n\n\n${block("test_graveyard_a", "a")}` }, {} as never);
  await add.execute({ code: block("test_graveyard_b", "b") }, {} as never);
  const text = readFileSync(path.join(targetDir, graveyardFile), "utf8");
  assert.match(text, /^import pytest\nfrom calc\.core import Till, add, subtract\nfrom calc\.core import add\n/);
  assert.ok(text.includes("test_graveyard_a") && text.includes("test_graveyard_b"));

  const restored = putBack(text, block("test_graveyard_c", "c"));
  assert.deepEqual(restored.dropped, ["graveyard: a", "graveyard: b"]);
  assert.match(restored.code, /test_graveyard_c[\s\S]*test_graveyard_a[\s\S]*test_graveyard_b/);

  assert.equal(pyLint(block("test_x", "x"), ""), undefined);
  const bad = (body: string) => pyLint(`def test_x():\n    ${body}\n`, "");
  assert.match(bad("pass")!, /^lint assert:/);
  assert.match(bad("assert print(1)")!, /^lint no-console:/);
  assert.match(bad("assert date.today()")!, /^lint no-real-clock:/);
  assert.match(bad("assert time.sleep(1)")!, /^lint no-timers:/);
});

test("a Python mutant is probed, written, verified with pytest and committed", { skip: noPytest }, async (t) => {
  const { dir, targetDir, config, target, options } = await setup(t);
  // What prepare does beside installing mutmut, which a test must not do.
  await excludeScratch(targetDir);
  const report = await mutmutEngine.runUnit(target, unit, { ...options, tests: unit.tests });
  const mutant = report.mutants[0]!;
  const nightDir = path.join(dir, "runs", "2026-12-23");
  mkdirSync(nightDir, { recursive: true });
  const queue = openQueue(nightDir);
  enqueueKillMutant(queue, unit, mutant, "normal");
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
  const code = 'from calc.core import add\n\n\ndef test_graveyard_sum():\n    """graveyard: Mutmut at L2 add returns the sum"""\n    assert add(2, 3) == 5\n';
  const write = { content: "", toolCalls: [{ id: "w", name: "add_graveyard_test", arguments: { code } }] };
  let writes = 0;
  const probe = { imports: ["from calc.core import add"], cases: [{ name: "sum", code: "add(2, 3)" }] };
  const job = killMutantJob({
    proberModel: functionModel({ id: "prober-model", respond: () => JSON.stringify(probe) }),
    triageModel: functionModel({ id: "triage-model", respond: () => triageReply("killable") }),
    writerModel: functionModel({ id: "writer-model", respond: () => (writes++ === 0 ? write : "done") }),
    runMutant: (run) => mutmutEngine.runOne(target, unit, run.mutant, run.graveyardFile, { ...options, configPath: run.configPath }),
  });
  const result = await job(queue.list()[0]!, context);

  assert.equal(result?.verdict, "killed");
  assert.equal(result?.testName, "graveyard: Mutmut at L2 add returns the sum");
  assert.deepEqual(readEvidence(nightDir, mutantKey(mutant)).witness, { case: "add(2, 3)", original: 5, mutant: -1 });
  assert.match(await git(targetDir, ["show", `HEAD:${graveyardFile}`]), /def test_graveyard_sum/);
  assert.match(readFileSync(path.join(targetDir, unit.source), "utf8"), /return a \+ b/);
  assert.deepEqual(await status(targetDir), []);
  assert.equal(await pyParses("def f(:\n", path.join(dir, "scratch"), "python"), false);
  assert.equal(await pyParses("x = 1\n", path.join(dir, "scratch"), "python"), true);
});
