import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { runCommand, taskkillPath } from "../src/tools/exec.ts";
import { buildTestCommand, runTests, runUnderEnvs } from "../src/tools/testRunner.ts";

function script(t: TestContext, code: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "graveyard-runner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  writeFileSync(path.join(dir, "fake-test.js"), code);
  return dir;
}

const base = { testCommand: "node fake-test.js {tests}", tests: ["a.test.js"], timeoutMs: 30_000 };

test("taskkill is addressed by absolute path under SystemRoot", () => {
  assert.equal(taskkillPath({ SystemRoot: "D:\\Win" }), "D:\\Win\\System32\\taskkill.exe");
  assert.equal(taskkillPath({}), "C:\\Windows\\System32\\taskkill.exe");
});

test("{tests} becomes one argument per test file", () => {
  assert.deepEqual(buildTestCommand('npx jest {tests} --coverage=false -t "two words"', ["a.js", "b c.js"]), [
    "npx",
    "jest",
    "a.js",
    "b c.js",
    "--coverage=false",
    "-t",
    "two words",
  ]);
  assert.deepEqual(buildTestCommand("run --files={tests}", ["a.js", "b.js"]), ["run", "--files=a.js b.js"]);
});

test("a run reports pass or fail, the exit code and the environment it got", async (t) => {
  const cwd = script(t, "console.log(process.argv.slice(2).join(), process.env.WHO); process.exit(Number(process.env.CODE ?? 0));");
  const pass = await runTests({ ...base, cwd, env: { WHO: "crew" } });
  assert.equal(pass.passed, true);
  assert.equal(pass.exitCode, 0);
  assert.equal(pass.output.trim(), "a.test.js crew");
  assert.ok(pass.durationMs >= 0);

  const fail = await runTests({ ...base, cwd, env: { CODE: "3" } });
  assert.equal(fail.passed, false);
  assert.equal(fail.exitCode, 3);
});

test("only the last 4000 characters of output are kept", async (t) => {
  const cwd = script(t, "process.stdout.write('x'.repeat(10000) + 'END');");
  const run = await runTests({ ...base, cwd });
  assert.equal(run.output.length, 4000);
  assert.ok(run.output.endsWith("xEND"));
});

test("a timeout kills the command and its children", async (t) => {
  // The child shares the output pipe, so the run would hang if only the parent were killed.
  const cwd = script(
    t,
    "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' }); setTimeout(() => {}, 60000);",
  );
  const run = await runTests({ ...base, cwd, timeoutMs: 1000 });
  assert.equal(run.passed, false);
  assert.equal(run.timedOut, true);
  assert.ok(run.durationMs < 20_000);
});

test("the tests run once per verify environment, counting the passes", async (t) => {
  const cwd = script(t, "process.exit(process.env.TZ === 'Pacific/Auckland' ? 1 : 0);");
  const verifyEnv = [{ TZ: "UTC" }, { TZ: "Pacific/Auckland" }, { TZ: "America/New_York" }];
  const result = await runUnderEnvs({ ...base, cwd }, verifyEnv);
  assert.deepEqual([result.passed, result.passedRuns, result.totalRuns], [false, 2, 3]);
  assert.deepEqual(result.runs.map((run) => run.env), verifyEnv);
  assert.equal((await runUnderEnvs({ ...base, cwd }, [{ TZ: "UTC" }])).passed, true);
});

test("npx runs without a shell, and a missing program is an error", async () => {
  const options = { cwd: tmpdir(), timeoutMs: 60_000 };
  const npx = await runCommand("npx", ["--version"], options);
  assert.equal(npx.exitCode, 0);
  assert.match(npx.stdout, /^\d+\.\d+\.\d+/);
  await assert.rejects(runCommand("graveyard-no-such-program", [], options), /Cannot run/);
});
