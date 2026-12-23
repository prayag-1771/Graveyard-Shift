// The target's own linter in verify. SPEC.md section 7, step 1b. A small node script stands in for
// the linter; no network, no real model and no real Stryker.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { functionModel, type ScriptedModel } from "@future-agi/omega-core/testing";
import { validateConfig } from "../src/config.ts";
import { killMutantJob } from "../src/jobs/killMutant.ts";
import { createNightLog } from "../src/log.ts";
import type { NightContext } from "../src/night.ts";
import { enqueueKillMutant, openQueue } from "../src/queue.ts";
import { git, status } from "../src/tools/git.ts";
import { goodTest, graveyardFile, makeTarget, mutant, triageReply, unit } from "./fixtures/kill-project.ts";
import { projectConfig } from "./fixtures/night-project.ts";

const marked = goodTest.replace("toBe(5));", "toBe(5)); // LINT_ERROR");

/** Notes each call in calls.txt; `--fix` removes the marker, `--meddle` also edits the source. */
const LINTER = `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const file = args.at(-1);
fs.appendFileSync(path.join(__dirname, "calls.txt"), args.join(" ") + "\\n");
const text = fs.readFileSync(file, "utf8");
if (args.includes("--fix")) fs.writeFileSync(file, text.replaceAll(" // LINT_ERROR", ""));
if (args.includes("--meddle")) fs.writeFileSync("src/math.js", "changed");
if (!args.includes("--fix") && text.includes("LINT_ERROR")) {
  console.log(file + ": LINT_ERROR is not allowed " + "x".repeat(1000));
  process.exit(1);
}
`;

function writer(code: string): ScriptedModel {
  let calls = 0;
  return functionModel({
    id: "writer-model",
    respond: () => {
      if (calls++ > 0) return "done";
      return { content: "", toolCalls: [{ id: "w", name: "add_graveyard_test", arguments: { code } }] };
    },
  }) as ScriptedModel;
}

async function setup(t: TestContext) {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const targetDir = path.join(dir, "work", "target");
  const nightDir = path.join(dir, "runs", "2026-12-23");
  const queue = openQueue(nightDir);
  const config = projectConfig(dir);
  config.writer = "omega";
  // Outside the target, so that it is not taken for a writer's scratch file.
  const script = path.join(dir, "lint.cjs");
  writeFileSync(script, LINTER);
  const command = (flags = "") => `node "${script}" ${flags} {files}`;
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
  enqueueKillMutant(queue, unit, mutant, "normal");
  enqueueKillMutant(queue, unit, { ...mutant, replacement: "a * b" }, "normal");
  /** A new job each time, as after a restart. */
  const run = (model: ScriptedModel, job = 0) =>
    killMutantJob({
      runMutant: async () => "Killed",
      triageModel: functionModel({ id: "triage-model", respond: () => triageReply("killable") }),
      writerModel: model,
    })(queue.list()[job]!, context);
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
  const calls = () => read(path.join(dir, "calls.txt")).split("\n").filter(Boolean);
  const log = () => read(path.join(nightDir, "night-shift.log"));
  const graveyard = () => read(path.join(targetDir, graveyardFile));
  return { dir, targetDir, nightDir, config, command, run, calls, log, graveyard };
}

test("a test that fails the linter fails the attempt, and the next writer sees the errors", async (t) => {
  const { config, command, run, targetDir } = await setup(t);
  config.target.lintCommand = command();
  await assert.rejects(run(writer(marked)), (error: Error) => {
    assert.match(error.message, /^lint: test\/math\.graveyard\.test\.js: LINT_ERROR is not allowed x+$/);
    assert.equal(error.message.length, "lint: ".length + 600);
    return true;
  });
  assert.deepEqual(await status(targetDir), []);

  const next = writer(goodTest);
  assert.equal((await run(next))?.verdict, "killed");
  assert.match(JSON.stringify(next.requests[0]!.messages), /Attempt 1 failed: lint: .*LINT_ERROR is not allowed/);
});

test("lintFixCommand runs first, and what it mends is committed", async (t) => {
  const { config, command, run, calls, graveyard } = await setup(t);
  config.target.lintCommand = command();
  config.target.lintFixCommand = command("--fix");
  assert.equal((await run(writer(marked)))?.verdict, "killed");
  assert.deepEqual(calls(), [`--fix ${graveyardFile}`, graveyardFile]);
  assert.doesNotMatch(graveyard(), /LINT_ERROR/);
});

test("a lintFixCommand that changes another file fails the attempt and is undone", async (t) => {
  const { config, command, run, targetDir } = await setup(t);
  config.target.lintCommand = command();
  config.target.lintFixCommand = command("--fix --meddle");
  await assert.rejects(run(writer(goodTest)), /writer touched src\/math\.js/);
  assert.deepEqual(await status(targetDir), []);
});

test("a file that fails lint as committed is not linted, and the log says so once", async (t) => {
  const { targetDir, nightDir, config, command, run, calls, log } = await setup(t);
  config.target.lintCommand = command();
  config.target.lintFixCommand = command("--fix");
  writeFileSync(path.join(targetDir, graveyardFile), marked.replace("add returns", "an earlier night: add returns"));
  await git(targetDir, ["add", "test"]);
  await git(targetDir, ["commit", "--quiet", "-m", "an earlier night"]);
  const merged = () => git(targetDir, ["update-ref", "refs/remotes/origin/dev", "HEAD"]);
  await merged();
  // Only the new test: the committed file already declares what it uses.
  const added = (name: string) => `test("graveyard: ArithmeticOperator at L1 ${name}", () => expect(add(2, 3)).toBe(5));\n`;

  assert.equal((await run(writer(added("one"))))?.verdict, "killed");
  assert.deepEqual(calls(), [graveyardFile]);
  await merged();
  // The committed file has changed, so it is checked again, but not said again.
  assert.equal((await run(writer(added("two")), 1))?.verdict, "killed");
  assert.deepEqual(calls(), [graveyardFile, graveyardFile]);
  assert.equal(log().match(/not linting test\/math\.graveyard\.test\.js: it fails lint as committed/g)?.length, 1);
  assert.equal(JSON.parse(readFileSync(path.join(nightDir, "lint.json"), "utf8")).math.passed, false);
});

test("a committed version is checked once, also after a restart", async (t) => {
  const { targetDir, config, command, run, calls } = await setup(t);
  config.target.lintCommand = command();
  writeFileSync(path.join(targetDir, graveyardFile), "// an earlier night\n");
  await git(targetDir, ["add", "test"]);
  await git(targetDir, ["commit", "--quiet", "-m", "an earlier night"]);
  await git(targetDir, ["update-ref", "refs/remotes/origin/dev", "HEAD"]);
  await assert.rejects(run(writer(marked)), /^Error: lint: /);
  await assert.rejects(run(writer(marked)), /^Error: lint: /);
  // The committed file once, then each attempt's.
  assert.equal(calls().length, 3);
});

test("without a lintCommand nothing changes", async (t) => {
  const { nightDir, config, command, run, calls, graveyard } = await setup(t);
  config.target.lintFixCommand = command("--fix");
  assert.equal((await run(writer(marked)))?.verdict, "killed");
  assert.deepEqual(calls(), []);
  assert.match(graveyard(), /LINT_ERROR/);
  assert.equal(existsSync(path.join(nightDir, "lint.json")), false);
});

test("the lint commands are optional and must hold {files}", async (t) => {
  const { dir } = await setup(t);
  const raw = JSON.parse(readFileSync(path.join(dir, "graveyard.config.json"), "utf8"));
  const withTarget = (extra: object) => validateConfig({ ...raw, target: { ...raw.target, ...extra } }).target;
  delete raw.target.lintCommand;
  delete raw.target.lintFixCommand;
  assert.equal(withTarget({}).lintCommand, undefined);
  const set = withTarget({ lintCommand: "npx eslint {files}", lintFixCommand: "npx eslint --fix {files}" });
  assert.deepEqual([set.lintCommand, set.lintFixCommand], ["npx eslint {files}", "npx eslint --fix {files}"]);
  assert.throws(() => withTarget({ lintCommand: "npx eslint" }), /target\.lintCommand: expected a command containing/);
  assert.throws(() => withTarget({ lintFixCommand: "" }), /target\.lintFixCommand/);
});
