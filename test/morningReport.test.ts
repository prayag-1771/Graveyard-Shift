// The morning report, built from a hand-made night with known numbers.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { JsonObject } from "@future-agi/omega-core";
import { updateWriterRecord } from "../src/agents/ladder.ts";
import { run } from "../src/cli.ts";
import { keyHash } from "../src/jobs/killMutant.ts";
import { enqueueKillMutant, enqueueMutateUnit, openQueue } from "../src/queue.ts";
import { writeMorningReport } from "../src/report/morningReport.ts";
import { mutantKey, type Mutant } from "../src/tools/stryker.ts";
import { makeProject, projectConfig } from "./fixtures/night-project.ts";

const unit = (name: string) => ({ name, source: `src/${name}.js`, tests: [`test/${name}.test.js`] });
const mutant = (name: string, line: number): Mutant => ({
  id: String(line),
  file: `src/${name}.js`,
  mutatorName: "ConditionalExpression",
  replacement: "true",
  location: { start: { line, column: 1 }, end: { line, column: 5 } },
  status: "Survived",
});
const score = (killed: number, timeout: number, survived: number) => ({
  total: killed + timeout + survived,
  killed,
  timeout,
  survived,
  noCoverage: 0,
  score: (100 * (killed + timeout)) / (killed + timeout + survived),
});

/**
 * Unit a: two killed, three equivalent, one dead, one stopped part way. Unit b: one equivalent.
 * The night ran 01:00-02:00, was down, and ran again 03:00-04:00.
 */
function makeNight(t: TestContext) {
  const dir = makeProject(["a", "b"]);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const nightDir = path.join(dir, "runs", "2026-12-23");
  mkdirSync(path.join(nightDir, "checkpoints"), { recursive: true });
  const queue = openQueue(nightDir);
  const settle = (key: string, result: JsonObject) => {
    queue.complete(queue.lease("w", { idempotencyKey: key })!.leaseId, { result });
  };
  for (const name of ["a", "b"]) {
    enqueueMutateUnit(queue, unit(name), "normal");
    settle(`unit:src/${name}.js`, {});
  }
  const kill = (name: string, line: number) => {
    enqueueKillMutant(queue, unit(name), mutant(name, line), "normal");
    return mutantKey(mutant(name, line));
  };
  settle(kill("a", 20), { verdict: "killed", commit: "c2", bug: "drops <negative> | values", testName: "graveyard: second" });
  settle(kill("a", 3), { verdict: "killed", commit: "c1", bug: "accepts an empty string", testName: "graveyard: first" });
  for (const line of [30, 31, 32]) settle(kill("a", line), { verdict: "equivalent", reason: "same for every input" });
  settle(kill("b", 8), { verdict: "equivalent", reason: "unreachable" });
  const dead = kill("a", 40);
  for (let i = 0; i < 3; i++) {
    queue.fail(queue.lease("w", { idempotencyKey: dead })!.leaseId, "Stryker reports the mutant as Survived, not Killed");
  }
  const pending = kill("a", 50);
  writeFileSync(path.join(nightDir, "checkpoints", `${keyHash(pending)}.json`), JSON.stringify({ nextNodeIds: ["verify"] }));
  queue.close?.();

  const at = (hour: number, message: string, agent = "system") =>
    JSON.stringify({ time: new Date(2026, 11, 23, hour, 0).toISOString(), agent, message });
  writeFileSync(
    path.join(nightDir, "events.jsonl"),
    [
      at(1, "ranked 2 units (sonar): 1 high, 1 normal, 0 low", "scout"),
      at(2, "killed a", "hunter"),
      at(3, "tracing to runs/2026-12-23/trace.json only (no Future AGI keys)"),
      at(3, "restart: 4 done, 2 queued, 1 leased (stale, held by pid 7)"),
      at(3, "picked up again from step 6 of 8 (verify) for a ConditionalExpression at L20"),
      at(4, "no more kill-mutant jobs"),
      at(9, "morning report written", "report"),
      '{"torn',
    ].join("\n"),
  );
  writeFileSync(
    path.join(nightDir, "scores.json"),
    JSON.stringify({
      a: { source: "src/a.js", baseline: score(4, 1, 5), after: score(6, 1, 3) },
      b: { source: "src/b.js", baseline: score(8, 0, 2) },
    }),
  );
  writeFileSync(path.join(nightDir, "spend.jsonl"), '{"usd":1}\n{"usd":0.25}\n');
  writeFileSync(
    path.join(nightDir, "sonar.json"),
    JSON.stringify({ "src/a.js": { complexity: 41 }, "src/b.js": { complexity: 90 } }),
  );
  writeFileSync(
    path.join(nightDir, "outcome.json"),
    JSON.stringify({ pr: { number: 3, url: "https://github.com/x/y/pull/3", draft: false }, gate: { status: "PASSED", detail: "" } }),
  );
  return { dir, nightDir };
}

test("the report has every section, in order, with the night's numbers", (t) => {
  const { dir, nightDir } = makeNight(t);
  const files = writeMorningReport(nightDir, projectConfig(dir));
  const md = readFileSync(files.markdown, "utf8");

  const sections = ["Your tests got stronger overnight.", "## What I did", "## Bugs your tests now catch", "## Needs you", "## Metrics", "## How to check"];
  const positions = sections.map((section) => md.indexOf(section));
  assert.ok(positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1]!)), md);

  for (const line of [
    // (5 + 8) of 20 before, (7 + 8) of 20 after; b got no test, so its score stands.
    "- Mutation score (units scanned tonight): 65.0% -> 75.0%",
    "- Mutants killed: 2",
    "- Tests added: 2",
    "- Pull request: https://github.com/x/y/pull/3 (ready for review)",
    "- Quality gate: PASSED",
    "| a | 50.0% | 70.0% |",
    "| b | 80.0% | 80.0% |",
    "- Start: 2026-12-23 01:00",
    "- End: 2026-12-23 04:00",
    "- Hours worked: 2.0",
    "- Restarts: 1",
    "- Restarted at 2026-12-23 03:00: resumed 1 job(s) from their last saved step: a ConditionalExpression at L20 (step 6 of 8, verify)",
    "- Mutant jobs: 2 killed, 4 equivalent, 1 dead, 1 not finished",
    "- All jobs: 8 done, 1 dead, 1 not finished",
    "- Stopped part way: a ConditionalExpression at L50:1 (next: step 7, verify)",
    "| 3:1 | ConditionalExpression | accepts an empty string | graveyard: first |",
    "| 20:1 | ConditionalExpression | drops &lt;negative> \\| values | graveyard: second |",
    "- a ConditionalExpression at L30:1: same for every input",
    "- b ConditionalExpression at L8:1: unreachable",
    "- a ConditionalExpression at L40:1: Stryker reports the mutant as Survived, not Killed",
    // b is more complex but has only one unkilled mutant.
    "- a: cognitive complexity 41, 4 dead or equivalent mutants",
    "git checkout graveyard/night-2026-12-23",
    "npx jest test/a.graveyard.test.js --coverage=false",
  ]) {
    assert.ok(md.includes(line), `missing: ${line}\n${md}`);
  }
  assert.match(md, /Model spend: \$1\.25 of \$5\.00/);
  assert.doesNotMatch(md, /b: cognitive complexity/);
});

/** A night with these log messages, and a checkpoint for one mutant per entry of `stopped`. */
function shortNight(t: TestContext, messages: string[], stopped: string[] = []) {
  const dir = makeProject(["a", "b"]);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const nightDir = path.join(dir, "runs", "2026-12-23");
  mkdirSync(path.join(nightDir, "checkpoints"), { recursive: true });
  const queue = openQueue(nightDir);
  for (const [i, name] of stopped.entries()) {
    enqueueKillMutant(queue, unit(name), mutant(name, i + 1), "normal");
    const file = `${keyHash(mutantKey(mutant(name, i + 1)))}.json`;
    writeFileSync(path.join(nightDir, "checkpoints", file), JSON.stringify({ nextNodeIds: ["verify"] }));
  }
  queue.close?.();
  const time = new Date(2026, 11, 23, 3, 0).toISOString();
  const events = messages.map((message) => JSON.stringify({ time, agent: "system", message }));
  writeFileSync(path.join(nightDir, "events.jsonl"), events.join("\n"));
  const files = writeMorningReport(nightDir, projectConfig(dir));
  return { md: readFileSync(files.markdown, "utf8"), html: readFileSync(files.html, "utf8") };
}

test("a restart is one line that counts each resumed job once and names the first three", (t) => {
  const resumed = (line: number) => `picked up again from step 5 of 8 (write) for a Regex at L${line}:1`;
  const again = Array.from({ length: 50 }, () => resumed(1));
  const { md, html } = shortNight(t, ["restart: 0 done", ...again, ...[2, 3, 4, 5, 6].map(resumed)]);
  const named = [1, 2, 3].map((line) => `a Regex at L${line}:1 (step 5 of 8, write)`).join("; ");
  const expected = `Restarted at 2026-12-23 03:00: resumed 6 job(s) from their last saved step: ${named}; and 3 more`;
  assert.deepEqual(md.match(/^- Restarted at .*$/gm), [`- ${expected}`]);
  assert.ok(html.includes(`<li>${expected}</li>`), html);
  assert.doesNotMatch(md, /L4:1/);
});

test("a restart with nothing to resume says so", (t) => {
  const { md } = shortNight(t, ["restart: 0 done"]);
  assert.ok(md.includes("- Restarted at 2026-12-23 03:00: no step to resume\n"), md);
});

test("more than five jobs stopped part way are one line, counted by unit", (t) => {
  const { md, html } = shortNight(t, [], ["a", "a", "a", "b", "b", "b", "b"]);
  const expected = "Stopped part way, saved for the next night: 7 mutant(s): b 4, a 3";
  assert.deepEqual(md.match(/^- Stopped part way.*$/gm), [`- ${expected}`]);
  assert.ok(html.includes(`<li>${expected}</li>`), html);
});

test("two jobs stopped part way keep a line each", (t) => {
  const { md } = shortNight(t, [], ["a", "b"]);
  assert.deepEqual(md.match(/^- Stopped part way.*$/gm)?.sort(), [
    "- Stopped part way: a ConditionalExpression at L1:1 (next: step 7, verify)",
    "- Stopped part way: b ConditionalExpression at L2:1 (next: step 7, verify)",
  ]);
});

test("a unit scanned with every mutant already killed counts, with its baseline as the score after", (t) => {
  const dir = makeProject(["a", "b"]);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const nightDir = path.join(dir, "runs", "trial");
  mkdirSync(nightDir, { recursive: true });
  const queue = openQueue(nightDir);
  for (const name of ["a", "b"]) {
    enqueueMutateUnit(queue, unit(name), "normal");
    queue.complete(queue.lease("w", { idempotencyKey: `unit:src/${name}.js` })!.leaseId, { result: {} });
  }
  queue.close?.();
  const scores = { a: { source: "src/a.js", baseline: score(10, 0, 0) }, b: { source: "src/b.js", baseline: score(4, 1, 0) } };
  writeFileSync(path.join(nightDir, "scores.json"), JSON.stringify(scores));

  const md = readFileSync(writeMorningReport(nightDir, projectConfig(dir)).markdown, "utf8");
  assert.ok(md.includes("- Mutation score (units scanned tonight): 100.0% -> 100.0%"), md);
  assert.ok(md.includes("| a | 100.0% | 100.0% |") && md.includes("| b | 100.0% | 100.0% |"), md);
  assert.doesNotMatch(md, /covered by subscription/);
});

test("the spend line is what counts against the budget; a subscription's share is shown apart", (t) => {
  const { dir, nightDir } = makeNight(t);
  updateWriterRecord(nightDir, mutantKey(mutant("a", 3)), { writer: "tirion", addUsd: 0.5, addCoveredUsd: 0.4 });
  updateWriterRecord(nightDir, mutantKey(mutant("a", 20)), { writer: "tirion", addUsd: 0.25, addCoveredUsd: 0.25 });
  const md = readFileSync(writeMorningReport(nightDir, projectConfig(dir)).markdown, "utf8");
  assert.match(md, /Model spend: \$1\.25 of \$5\.00 \(counted against the budget/);
  assert.ok(md.includes("- Tirion (estimate, covered by subscription): $0.65"), md);
  assert.ok(md.includes("- Writer tirion: 2 killed, $0.75"), md);
});

test("the HTML report is self-contained, fits a phone and escapes its text", (t) => {
  const { dir, nightDir } = makeNight(t);
  const html = readFileSync(writeMorningReport(nightDir, projectConfig(dir)).html, "utf8");
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /drops &lt;negative&gt; \| values/);
  assert.match(html, /<a href="https:\/\/github\.com\/x\/y\/pull\/3">/);
  assert.doesNotMatch(html, /<script|<link|<img|@import|url\(/);
  for (const heading of ["What I did", "Bugs your tests now catch", "Needs you", "Metrics", "How to check"]) {
    assert.ok(html.includes(`<h2>${heading}</h2>`), heading);
  }
});

test("a night with nothing to show says so, and report rebuilds a named night", async (t) => {
  const { dir } = makeNight(t);
  const empty = path.join(dir, "runs", "2026-12-24");
  mkdirSync(empty);
  const md = readFileSync(writeMorningReport(empty, projectConfig(dir)).markdown, "utf8");
  assert.match(md, /No tests were added tonight\./);
  assert.match(md, /Mutation score \(units scanned tonight\): not measured/);
  assert.match(md, /None tonight\./);
  assert.match(md, /Nothing\./);
  assert.match(md, /Pull request: none/);
  assert.match(md, /Start: unknown/);

  let out = "";
  const code = await run(["report", "--night", "2026-12-23"], { out: (text) => (out += text), err: (text) => (out += text) }, dir);
  assert.equal(code, 0, out);
  assert.match(out, /2026-12-23.*morning-report\.md/);
  assert.equal(await run(["report", "--night", "2026-01-01"], { out: () => {}, err: () => {} }, dir), 1);
});
