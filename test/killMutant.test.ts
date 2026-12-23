import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createProviderFromModel } from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { metered, spendPolicy } from "../src/agents/models.ts";
import { insideTarget, omegaWriter } from "../src/agents/omegaWriter.ts";
import { parseTriage } from "../src/agents/triage.ts";
import { validateConfig } from "../src/config.ts";
import { keyHash, killMutantJob, originalText, testNames, type KillMutantOptions } from "../src/jobs/killMutant.ts";
import { createNightLog } from "../src/log.ts";
import { moneySpent, type NightContext } from "../src/night.ts";
import { enqueueKillMutant, openQueue } from "../src/queue.ts";
import { git, status } from "../src/tools/git.ts";
import { mutantKey, type Mutant } from "../src/tools/stryker.ts";
import {
  goodTest,
  graveyardFile,
  makeTarget,
  mutant,
  testName,
  triageModel,
  unit,
  writerModel,
  addedTest,
  newFile,
} from "./fixtures/kill-project.ts";
import { projectConfig } from "./fixtures/night-project.ts";
import { allJobs } from "./fixtures/night-project.ts";

const key = mutantKey(mutant);

async function setup(t: TestContext) {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const targetDir = path.join(dir, "work", "target");
  const nightDir = path.join(dir, "runs", "2026-12-23");
  const log = createNightLog(nightDir);
  const queue = openQueue(nightDir);
  const config = projectConfig(dir);
  let spent = 0;
  const context: NightContext = {
    config,
    night: "2026-12-23",
    nightDir,
    targetDir,
    queue,
    log,
    spend: (usd) => (spent += usd),
    budgetUsd: 5,
  };
  const run = (options: KillMutantOptions, survivor: Mutant = mutant) => {
    enqueueKillMutant(queue, unit, survivor, "normal");
    return killMutantJob({ runMutant: async () => "Killed", ...options })(queue.list()[0]!, context);
  };
  const commits = async () => (await git(targetDir, ["log", "--format=%B%x00"])).split("\0").filter((m) => m.trim());
  const text = (file: string) => readFileSync(path.join(nightDir, file), "utf8");
  return { dir, targetDir, nightDir, context, config, queue, run, commits, text, spent: () => spent };
}

test("a killable mutant gets a verified test, committed once with its Mutant-Id", async (t) => {
  const { config, targetDir, nightDir, queue, run, commits, text, spent } = await setup(t);
  config.models.prices = { "triage-model": { inputPerMillionUsd: 1, outputPerMillionUsd: 10 } };
  const triage = triageModel();
  const writer = writerModel();
  const seen: string[] = [];
  const result = await run({
    triageModel: triage,
    writerModel: writer,
    runMutant: async (options) => {
      seen.push(options.graveyardFile, readdirSync(path.join(nightDir, "checkpoints")).join());
      return "Killed";
    },
  });

  assert.equal(result?.verdict, "killed");
  assert.equal(result?.testName, testName);
  assert.equal(result?.bug, "add returns the sum");
  // The checkpoint was on disk while verify ran.
  assert.deepEqual(seen, [graveyardFile, `${keyHash(key)}.json`]);
  assert.equal(readdirSync(path.join(nightDir, "checkpoints")).length, 0);
  const messages = await commits();
  assert.equal(messages.length, 2);
  assert.ok(
    // No reviewer is to be had here, so lint alone decided.
    messages[0]!.trim().endsWith(`add returns the sum\n\nReview: skipped (no reviewer free)\n\nMutant-Id: ${key}`) &&
      messages[0]!.includes("test(math): kill ArithmeticOperator mutant at L1"),
    messages[0],
  );
  assert.deepEqual(await status(targetDir), []);
  assert.equal(queue.list()[0]!.maxAttempts, 2);
  assert.equal(triage.calls, 1);
  assert.match(JSON.stringify(writer.requests[0]!.messages), /Hint: add two numbers/);
  assert.equal(spent(), 0.002);
  assert.match(text("night-shift.log"), /killed math ArithmeticOperator at L1:33 \(test passes 3\/3\)/);
  assert.match(text("night-shift.log"), /no price for writer-model/);

  // A rerun after the commit finds it and does nothing.
  const again = await run({ triageModel: triageModel(), writerModel: writerModel() });
  assert.equal(again?.commit, result?.commit);
  // The morning report needs these, even when the first result was lost.
  assert.deepEqual([again?.bug, again?.testName], [result?.bug, result?.testName]);
  assert.equal((await commits()).length, 2);
});

test("an equivalent verdict skips write, verify and commit", async (t) => {
  const { run, commits } = await setup(t);
  const writer = writerModel();
  const result = await run({
    triageModel: triageModel("equivalent"),
    writerModel: writer,
    runMutant: async () => assert.fail("verify must not run"),
  });
  assert.deepEqual(result, { verdict: "equivalent", reason: "it is equivalent" });
  assert.equal(writer.calls, 0);
  assert.equal((await commits()).length, 1);
});

test("a NoCoverage mutant is not triaged", async (t) => {
  const { run } = await setup(t);
  const triage = triageModel("equivalent");
  const result = await run({ triageModel: triage, writerModel: writerModel() }, { ...mutant, status: "NoCoverage" });
  assert.equal(result?.verdict, "killed");
  assert.equal(triage.calls, 0);
});

test("a writer that edits a source file is reverted, and the next writer hears why", async (t) => {
  const { targetDir, nightDir, run, commits, text } = await setup(t);
  const source = path.join(targetDir, unit.source);
  const original = readFileSync(source, "utf8");
  const writer = writerModel();
  const meddling = new Proxy(writer, {
    get: (model, property) =>
      property === "generate"
        ? (request: Parameters<typeof model.generate>[0]) => {
            writeFileSync(source, "exports.add = () => 0;\n");
            return model.generate(request);
          }
        : Reflect.get(model, property, model),
  });
  await assert.rejects(run({ triageModel: triageModel(), writerModel: meddling }), /writer touched src\/math\.js/);

  assert.equal(readFileSync(source, "utf8"), original);
  assert.equal(existsSync(path.join(targetDir, graveyardFile)), false);
  assert.equal(readdirSync(path.join(nightDir, "checkpoints")).length, 0);
  assert.equal((await commits()).length, 1);
  const [failure] = JSON.parse(text(`attempts/${keyHash(key)}.json`));
  assert.equal(failure.attempt, 1);
  assert.equal(failure.testCode, newFile);

  const next = writerModel();
  await run({ triageModel: triageModel(), writerModel: next });
  assert.match(JSON.stringify(next.requests[0]!.messages), /Attempt 1 failed: writer touched src\/math\.js/);
});

test("a failing test, a surviving mutant and a missing test each fail the attempt", async (t) => {
  const { targetDir, run, commits } = await setup(t);
  const attempt = (options: KillMutantOptions) => run({ triageModel: triageModel(), ...options });
  await assert.rejects(attempt({ writerModel: writerModel("process.exit(1);") }), /passed 0\/3 runs/);
  await assert.rejects(attempt({ writerModel: writerModel(), runMutant: async () => "Survived" }), /as Survived, not Killed/);
  await assert.rejects(attempt({ writerModel: scriptedModel({ id: "writer-model", turns: ["no"] }) }), /added no test/);
  await assert.rejects(attempt({ writerModel: scriptedModel({ id: "writer-model", turns: [new Error("model down")] }) }), /model down/);
  assert.deepEqual(await status(targetDir), []);
  assert.equal((await commits()).length, 1);
});

test("a SIGKILL during verify resumes at verify, with no second triage and one commit", async (t) => {
  const { dir, queue, commits } = await setup(t);
  const nightDir = path.join(dir, "runs", "2026-12-23");
  mkdirSync(nightDir, { recursive: true });
  writeFileSync(path.join(nightDir, "night.json"), JSON.stringify({ startedAt: Date.now() }));
  enqueueKillMutant(queue, unit, mutant, "normal");
  const child = path.join(import.meta.dirname, "fixtures", "kill-child.ts");

  const first = spawn(process.execPath, [child, dir, "hang"], { stdio: "ignore" });
  t.after(() => first.kill("SIGKILL"));
  const exited = once(first, "exit");
  // Generous: a child can take a minute just to start on a machine that is busy with a night.
  for (const limit = Date.now() + 600_000; !existsSync(path.join(dir, "verifying")); await sleep(50)) {
    assert.ok(Date.now() < limit && first.exitCode === null, "the first night never reached verify");
  }
  first.kill("SIGKILL");
  await exited;

  const second = spawn(process.execPath, [child, dir], { stdio: "inherit", timeout: 600_000 });
  const [code] = await once(second, "exit");
  assert.equal(code, 0);

  const log = readFileSync(path.join(nightDir, "night-shift.log"), "utf8");
  assert.match(log, /picked up again from step 7 of 9 \(verify\) for math ArithmeticOperator at L1:33/);
  const models = readFileSync(path.join(dir, "models.txt"), "utf8").trim().split("\n");
  assert.equal(models.filter((id) => id === "triage-model").length, 1);
  // The writer's two calls, both before the kill.
  assert.equal(models.filter((id) => id === "writer-model").length, 2);
  // The first commit, the test's and the merge of the worker's branch.
  assert.equal((await commits()).length, 3);
  assert.equal((await commits()).filter((message) => message.includes("Mutant-Id: ")).length, 1);
  assert.equal(allJobs(nightDir).list({ kind: "kill-mutant" })[0]!.state, "done");
});

test("invalid triage output counts as killable", () => {
  const invalid = { verdict: "killable", reason: "triage output invalid", hint: "" };
  for (const text of ["yes", "null", "[]", '{"verdict":"maybe","reason":"x","hint":""}', '{"verdict":"equivalent"}']) {
    assert.deepEqual(parseTriage(text), invalid, text);
  }
  const valid = { verdict: "equivalent", reason: "same", hint: "" };
  assert.deepEqual(parseTriage(JSON.stringify(valid)), valid);
  assert.deepEqual(parseTriage("```json\n" + JSON.stringify(valid) + "\n```"), valid);
});

test("long adversarial input is parsed quickly", () => {
  const started = performance.now();
  const spaces = " ".repeat(100_000);
  assert.equal(parseTriage("```" + spaces + "x").reason, "triage output invalid");
  assert.equal(parseTriage("```json" + spaces + "```" + spaces + "x").reason, "triage output invalid");
  // An unterminated name full of backslashes.
  assert.deepEqual(testNames("test('graveyard: " + "\\".repeat(10_000) + "\n"), []);
  assert.ok(performance.now() - started < 1000);
  assert.deepEqual(testNames("test('graveyard: it\\'s \\\\ kept', f)"), ["graveyard: it\\'s \\\\ kept"]);
});

test("the writer's reads stay inside the target", async (t) => {
  const { dir, targetDir } = await setup(t);
  assert.equal(insideTarget(targetDir, unit.source), path.join(targetDir, "src", "math.js"));
  for (const file of ["../../graveyard.config.json", path.join(dir, "graveyard.config.json"), ".git/config", "."]) {
    assert.throws(() => insideTarget(targetDir, file), /inside the target/, file);
  }
});

test("the original text of a location is cut by line and column", () => {
  const source = "abc\ndefg\nhij\n";
  assert.equal(originalText(source, { start: { line: 2, column: 2 }, end: { line: 2, column: 4 } }), "ef");
  assert.equal(originalText(source, { start: { line: 1, column: 2 }, end: { line: 3, column: 2 } }), "bc\ndefg\nh");
});

test("a real provider accepts its spend limit, priced or not", async () => {
  const price = { inputPerMillionUsd: 1, outputPerMillionUsd: 10 };
  const model = createProviderFromModel("google:gemini-3.5-pro", { env: { GEMINI_API_KEY: "test-key" } });
  assert.deepEqual(spendPolicy(model, price, 2), { maxRunUsd: 2, priceTable: { [model.id]: price }, mode: "block" });
  assert.deepEqual(spendPolicy(model, undefined, 2), { maxRunTokens: 500_000, mode: "block" });
});

test("the writer on a real provider stays under its limit and reports its spend", async (t) => {
  const { targetDir } = await setup(t);
  const usage = { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 };
  const reply = (message: object, finish_reason: string) =>
    new Response(JSON.stringify({ choices: [{ message: { role: "assistant", ...message }, finish_reason }], usage }), {
      headers: { "content-type": "application/json" },
    });
  const toolCall = {
    id: "c1",
    type: "function",
    function: { name: "add_graveyard_test", arguments: JSON.stringify({ code: goodTest }) },
  };
  const price = { inputPerMillionUsd: 1, outputPerMillionUsd: 10 };

  for (const priced of [price, undefined]) {
    const replies = [reply({ content: null, tool_calls: [toolCall] }, "tool_calls"), reply({ content: "done" }, "stop")];
    const real = createProviderFromModel("google:gemini-3.5-pro", {
      env: { GEMINI_API_KEY: "test-key" },
      fetch: async () => replies.shift()!,
    });
    let spent = 0;
    await omegaWriter(
      { task: "write it", targetDir, graveyardFile, testCommand: "node {tests}" },
      metered(real, priced, (usd) => (spent += usd)),
      spendPolicy(real, priced, 5),
    );
    assert.equal(replies.length, 0);
    assert.equal(readFileSync(path.join(targetDir, graveyardFile), "utf8"), addedTest);
    assert.equal(spent.toFixed(4), priced ? "0.0040" : "0.0000");
  }

  // The limit still binds through the meter: a call that cannot fit is never sent.
  const costly = { inputPerMillionUsd: 1_000_000, outputPerMillionUsd: 1_000_000 };
  const unreachable = createProviderFromModel("google:gemini-3.5-pro", {
    env: { GEMINI_API_KEY: "test-key" },
    fetch: async () => assert.fail("the model must not be called"),
  });
  await assert.rejects(
    omegaWriter(
      { task: "write it", targetDir, graveyardFile, testCommand: "node {tests}" },
      metered(unreachable, costly, () => {}),
      spendPolicy(unreachable, costly, 0.01),
    ),
    /budget/i,
  );
});

test("model prices are validated", () => {
  const raw = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "graveyard.config.json"), "utf8"));
  raw.models.prices = { "a:b": { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } };
  assert.deepEqual(validateConfig(raw).models.prices, raw.models.prices);
  raw.models.prices["a:b"].outputPerMillionUsd = 0;
  assert.throws(() => validateConfig(raw), /models\.prices\["a:b"\]\.outputPerMillionUsd/);
});
