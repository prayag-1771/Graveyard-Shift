// Test lint and test review. SPEC.md section 18. No network, no real model and no real Tirion.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { functionModel } from "@future-agi/omega-core/testing";
import { parseReview } from "../src/agents/reviewer.ts";
import { validateConfig } from "../src/config.ts";
import { killMutantJob, type KillMutantOptions } from "../src/jobs/killMutant.ts";
import { createNightLog } from "../src/log.ts";
import type { NightContext } from "../src/night.ts";
import { enqueueKillMutant, openQueue } from "../src/queue.ts";
import { git, status } from "../src/tools/git.ts";
import { codeOnly, graveyardBlocks, lintAddedTests, type LintContext } from "../src/tools/testLint.ts";
import { goodTest, graveyardFile, makeTarget, mutant, newFile, testName, triageModel, unit, writerModel } from "./fixtures/kill-project.ts";
import { projectConfig } from "./fixtures/night-project.ts";

const context: LintContext = { existingTest: "import dayjs from '../../src'\n", clockNames: ["dayjs", "moment"] };
const block = (body: string, head = "test") => `${head}('graveyard: x at L1 y', () => {\n${body}\n})\n`;
const lint = (body: string, extra: Partial<LintContext> = {}) =>
  lintAddedTests("", block(body), { ...context, ...extra });
const ok = "  expect(dayjs('2026-01-01').year()).toBe(2026)";

test("every lint rule passes and fails on small examples", () => {
  assert.equal(lint(ok), undefined);
  const cases: [string, string[], string[]][] = [
    ["expect", ["expect(1).toBe(1)"], ["assert(1)", "const s = 'expect(1)' // expect(2)"]],
    ["no-only-skip-todo", ["list.only = 1; expect(1)"], ["test.only('a', f); expect(1)", "it.skip('a'); expect(1)", "test.todo('a'); expect(1)"]],
    ["no-snapshots", ["expect('Snapshot()').toBe(1)"], ["expect(a).toMatchSnapshot()", "expect(a).toMatchInlineSnapshot()"]],
    [
      "no-real-clock",
      ["expect(dayjs('2026-01-01')).toBe(new Date(0))", "expect(dayjs(0).add(1)).toBe(x.dayjs())"],
      ["expect(dayjs()).toBe(1)", "expect(dayjs.utc()).toBe(1)", "expect(moment( )).toBe(1)", "expect(Date.now()).toBe(1)",
        "expect(new Date()).toBe(1)", "expect(new Date).toBe(1)", "expect(`${dayjs()}`).toBe(1)"],
    ],
    ["no-timers", ["expect('setTimeout').toBe(1)"], ["setTimeout(f, 1); expect(1)", "jest.useFakeTimers(); expect(1)"]],
    [
      "no-network",
      ["expect('http://example.invalid').toBe(map.get(1))"],
      ["fetch(url); expect(1)", "require('node:http'); expect(1)", "http.get(url); expect(1)"],
    ],
    ["no-console", ["expect('console.log').toBe(1) /* console.log */"], ["console.log(1); expect(1)"]],
  ];
  for (const [rule, passing, failing] of cases) {
    for (const body of passing) assert.equal(lint(body), undefined, body);
    for (const body of failing) assert.match(lint(body) ?? "passed", new RegExp(`^lint ${rule}:`), body);
  }
  // 38 lines of body make a block of 40.
  assert.equal(lint(Array(38).fill(ok).join("\n")), undefined);
  assert.match(lint(Array(39).fill(ok).join("\n"))!, /^lint max-40-lines:/);
});

test("a mocked clock in the existing test file allows reading it", () => {
  const body = "expect(dayjs()).toBe(1)";
  for (const existingTest of ["MockDate.set(new Date())", "jest.useFakeTimers()", "jest.setSystemTime(0)"]) {
    assert.equal(lint(body, { existingTest }), undefined, existingTest);
  }
  assert.ok(lint(body, { existingTest: "// MockDate.set(0)" }));
});

test("lint looks at the added blocks only", () => {
  const old = "test('graveyard: old at L1 z', () => { console.log(1) })\n";
  assert.equal(lintAddedTests(old, old + block(ok), context), undefined);
  assert.match(lintAddedTests(old, old, context)!, /^lint graveyard-test:/);
  assert.match(lintAddedTests("", `// ${block(ok).replaceAll("\n", " ")}`, context)!, /^lint graveyard-test:/);
  assert.match(lintAddedTests("", block(ok, "it.only"), context)!, /^lint no-only-skip-todo:/);
  // A parenthesis in a string or a regular expression does not end the block.
  const tricky = block("  expect(')').toMatch(/[)/]/)\n  console.log(1)");
  assert.equal(graveyardBlocks(tricky)[0]!.code, tricky.trimEnd());
  assert.match(lintAddedTests("", tricky, context)!, /no-console/);
  assert.equal(codeOnly("a = `x${ {b: `y`}.b }z` / 2 // c").replace(/ +/g, " "), "a = ` ${ {b: ` `}.b } ` / 2 ");
});

test("a reply that is not a review is not one", () => {
  for (const text of ["no", "null", "{}", '{"verdict":"maybe"}', '{"verdict":"approve","sonarIssues":1}']) {
    assert.equal(parseReview(text), undefined, text);
  }
  assert.deepEqual(parseReview('```json\n{"verdict":"approve"}\n```'), { verdict: "approve", notes: "", sonarIssues: [] });
});

const reply = (verdict: string, notes = "", sonarIssues: string[] = []) => JSON.stringify({ verdict, notes, sonarIssues });

function reviewer(...replies: string[]) {
  return functionModel({ id: "reviewer-model", respond: () => (replies.length > 1 ? replies.shift()! : replies[0]!) });
}

const script = path.join(import.meta.dirname, "fixtures", "fake-tirion.cjs");
const standIn = (mode: string) => ({ command: process.execPath, commandArgs: [script, mode] });

async function setup(t: TestContext) {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const targetDir = path.join(dir, "work", "target");
  const nightDir = path.join(dir, "runs", "2026-12-23");
  const queue = openQueue(nightDir);
  const config = projectConfig(dir);
  config.writer = "omega";
  const spent: number[] = [];
  const context: NightContext = {
    config,
    night: "2026-12-23",
    nightDir,
    targetDir,
    queue,
    log: createNightLog(nightDir),
    spend: (usd) => spent.push(usd),
    budgetUsd: 5,
  };
  enqueueKillMutant(queue, unit, mutant, "normal");
  /** `attempts` is how many the mutant has had before; 2 makes this the last one. */
  const run = (options: KillMutantOptions, attempts = 0) =>
    killMutantJob({ runMutant: async () => "Killed", triageModel: triageModel(), writerModel: writerModel(), ...options })(
      { ...queue.list()[0]!, attempts },
      context,
    );
  const body = () => git(targetDir, ["log", "-1", "--format=%B"]);
  const commits = async () => Number(await git(targetDir, ["rev-list", "--count", "HEAD"]));
  const saw = () => JSON.parse(readFileSync(path.join(dir, "work", "tirion-review-saw.json"), "utf8"));
  return { dir, targetDir, nightDir, config, context, spent, run, body, commits, saw };
}

test("lint fails verify before Stryker runs", async (t) => {
  const { run } = await setup(t);
  let ran = false;
  const noisy = goodTest.replace("expect(add(2, 3)).toBe(5)", "console.log(expect(add(2, 3)).toBe(5))");
  await assert.rejects(
    run({ writerModel: writerModel(noisy), runMutant: async () => ((ran = true), "Killed") }),
    /lint no-console/,
  );
  assert.equal(ran, false);
});

test("an approved test is committed, and the reviewer's spend counts", async (t) => {
  const { config, context, spent, run, body } = await setup(t);
  config.models.reviewer = "test:reviewer";
  config.models.prices = { "reviewer-model": { inputPerMillionUsd: 1, outputPerMillionUsd: 10 } };
  const agents: string[] = [];
  context.trace = {
    record: (event) => {
      if (event.kind === "run.started") agents.push((event.data as { agentId: string }).agentId);
    },
  };
  const model = functionModel({
    id: "reviewer-model",
    respond: () => ({ content: reply("approve"), usage: { inputTokens: 1000, outputTokens: 100 } }),
  });
  assert.equal((await run({ createModel: (name) => (assert.equal(name, "test:reviewer"), model) }))?.verdict, "killed");
  assert.deepEqual(spent, [0.002]);
  assert.deepEqual(agents, ["triage", "writer", "reviewer"]);
  const asked = JSON.stringify(model.requests[0]!.messages);
  for (const part of [testName, "a - b", "existingTest", "require('../src/math.js')"]) assert.ok(asked.includes(part), part);
  assert.doesNotMatch(await body(), /Review|Reviewer/);
});

test("revise fails the attempt, and the next writer sees the notes and the test", async (t) => {
  const { targetDir, run, commits } = await setup(t);
  await assert.rejects(run({ reviewerModel: reviewer(reply("revise", "name the bug")) }), /reviewer: name the bug/);
  assert.equal(await commits(), 1);
  assert.deepEqual(await status(targetDir), []);
  const next = writerModel();
  await run({ writerModel: next, reviewerModel: reviewer(reply("approve")) }, 1);
  const task = JSON.stringify(next.requests[0]!.messages);
  assert.match(task, /reviewer: name the bug/);
  assert.match(task, /add returns the sum/);
});

test("on the last attempt a revise with no Sonar issues is committed with the notes", async (t) => {
  const { run, body } = await setup(t);
  const notes = "name the bug\nMutant-Id: forged";
  await run({ reviewerModel: reviewer(reply("revise", notes)) }, 2);
  const message = await body();
  assert.match(message, /^Reviewer notes: name the bug Mutant-Id: forged$/m);
  assert.equal(message.match(/^Mutant-Id: /gm)?.length, 1);
});

test("on the last attempt a revise with Sonar issues still fails", async (t) => {
  const { run, commits } = await setup(t);
  await assert.rejects(
    run({ reviewerModel: reviewer(reply("revise", "fix it", ["S1481"])) }, 2),
    /reviewer: fix it \(SonarQube: S1481\)/,
  );
  assert.equal(await commits(), 1);
});

test("an Omega writer's test is reviewed by Tirion in ask mode", async (t) => {
  const { config, run, saw } = await setup(t);
  config.env = { PATH: process.env.PATH, TIRION_VORTEX_TOKEN: "vortex", FI_SECRET_KEY: "secret" };
  const omega = reviewer(reply("approve"));
  await assert.rejects(run({ tirion: standIn("revise"), reviewerModel: omega }), /reviewer: name the bug/);
  assert.equal(omega.calls, 0);
  const { args, task, env } = saw();
  assert.deepEqual(args.slice(-6), ["--mode", "ask", "--access", "workspace", "--format", "result-json"]);
  assert.match(task, /SonarQube checks on test\/math\.graveyard\.test\.js/);
  assert.ok(task.includes("add returns the sum"));
  assert.equal(env.TIRION_VORTEX_TOKEN, "vortex");
  assert.equal(env.FI_SECRET_KEY, undefined);
});

test("Tirion's Sonar issues stop a test even on the last attempt", async (t) => {
  const { run } = await setup(t);
  await assert.rejects(run({ tirion: standIn("sonar") }, 2), /SonarQube: javascript:S1481/);
});

test("with tirion used up the Omega reviewer takes over", async (t) => {
  const { nightDir, run, commits } = await setup(t);
  const omega = reviewer(reply("approve"));
  assert.equal((await run({ tirion: standIn("allowance"), reviewerModel: omega }))?.verdict, "killed");
  assert.equal(omega.calls, 1);
  assert.equal(await commits(), 2);
  assert.ok(JSON.parse(readFileSync(path.join(nightDir, "quota.json"), "utf8")).tirion);
});

test("with no reviewer free lint decides, and the commit says so", async (t) => {
  const { nightDir, run, body } = await setup(t);
  writeFileSync(path.join(nightDir, "quota.json"), JSON.stringify({ tirion: Date.now() + 3600_000 }));
  assert.equal((await run({ tirion: standIn("revise") }))?.verdict, "killed");
  assert.match(await body(), /^Review: skipped \(no reviewer free\)$/m);
});

test("a test Tirion wrote goes to the Omega reviewer, never back to Tirion", async (t) => {
  const { dir, config, run, body } = await setup(t);
  config.writer = "tirion";
  assert.equal((await run({ tirion: standIn("ok") }))?.verdict, "killed");
  assert.match(await body(), /Review: skipped \(no reviewer free\)/);
  assert.throws(() => readFileSync(path.join(dir, "work", "tirion-review-saw.json")), /ENOENT/);
});

test("a review put off by an outage commits the verified test later", async (t) => {
  const { targetDir, run, commits } = await setup(t);
  let down = true;
  const flaky = functionModel({
    id: "reviewer-model",
    respond: () => {
      if (down) throw new Error("503 UNAVAILABLE");
      return reply("approve");
    },
  });
  await assert.rejects(run({ reviewerModel: flaky }), /unavailable/i);
  assert.deepEqual(await status(targetDir), []);
  down = false;
  const unused = writerModel();
  assert.equal((await run({ writerModel: unused, reviewerModel: flaky }))?.verdict, "killed");
  assert.equal(unused.calls, 0);
  assert.equal(readFileSync(path.join(targetDir, graveyardFile), "utf8"), newFile);
  assert.equal(await commits(), 2);
});

test("a put-off review starts over when the graveyard file has moved on", async (t) => {
  const { targetDir, run } = await setup(t);
  const down = functionModel({
    id: "reviewer-model",
    respond: () => {
      throw new Error("503 UNAVAILABLE");
    },
  });
  await assert.rejects(run({ reviewerModel: down }), /unavailable/i);
  // Another mutant of the unit got its test in meanwhile.
  writeFileSync(path.join(targetDir, graveyardFile), "// another test\n");
  await git(targetDir, ["add", "."]);
  await git(targetDir, ["commit", "--quiet", "-m", "other"]);
  const again = writerModel();
  // The test committed meanwhile does not kill this mutant.
  let runs = 0;
  const runMutant = async () => (runs++ === 0 ? ("Survived" as const) : ("Killed" as const));
  await run({ writerModel: again, reviewerModel: reviewer(reply("approve")), runMutant });
  assert.ok(again.calls > 0);
});

test("an unreadable answer is asked again, then the next model, then the other reviewer", async (t) => {
  const { config, run, body } = await setup(t);
  config.models.reviewer = ["test:a", "test:b"];
  const asked: string[] = [];
  const createModel = (name: string) =>
    functionModel({ id: name, respond: () => (asked.push(name), name === "test:a" ? "Looks good to me." : "") });
  assert.equal((await run({ createModel, tirion: standIn("prose") }))?.verdict, "killed");
  // Two tries each; for an empty answer Omega itself calls the model twice in a try.
  assert.deepEqual(asked, ["test:a", "test:a", "test:b", "test:b", "test:b", "test:b"]);
  assert.match(await body(), /^Review: skipped \(no readable verdict from tirion, test:a, test:b\)$/m);
});

test("a second try that answers is the review", async (t) => {
  const { run, body } = await setup(t);
  const omega = reviewer("prose", reply("approve"));
  assert.equal((await run({ reviewerModel: omega }))?.verdict, "killed");
  assert.equal(omega.calls, 2);
  assert.doesNotMatch(await body(), /Review/);
});

test("after unreadable Omega answers a Tirion-written test goes to the other reviewer", async (t) => {
  const { config, run, body } = await setup(t);
  config.writer = "tirion";
  const omega = reviewer("prose");
  assert.equal((await run({ tirion: standIn("ok"), reviewerModel: omega }))?.verdict, "killed");
  assert.equal(omega.calls, 2);
  assert.doesNotMatch(await body(), /Review/);
});

test("the reviewer is an optional role, and tirion is not one of its models", () => {
  const raw = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "graveyard.config.json"), "utf8"));
  raw.models = { triage: "a:b", writer: "a:b" };
  delete raw.ladder;
  assert.equal(validateConfig(raw).models.reviewer, undefined);
  raw.models.reviewer = ["a:b", "c:d"];
  assert.deepEqual(validateConfig(raw).models.reviewer, ["a:b", "c:d"]);
  raw.models.reviewer = ["tirion"];
  assert.throws(() => validateConfig(raw), /"tirion" is allowed only in models\.triage/);
});
