import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  commandLine,
  mutantKey,
  mutateRange,
  parseReport,
  runSingleMutant,
  runUnit,
  summarize,
  survivors,
  type Mutant,
} from "../src/tools/stryker.ts";

const fixture = readFileSync(path.join(import.meta.dirname, "fixtures", "stryker-report.duration.json"), "utf8");
const source = "src/plugin/duration/index.js";

test("the real duration report has the expected counts and score", () => {
  const mutants = parseReport(fixture);
  assert.equal(mutants.length, 308);
  assert.ok(mutants.every((m) => m.file === source));
  const score = summarize(mutants);
  assert.deepEqual(
    { ...score, score: score.score.toFixed(2) },
    { total: 308, killed: 210, timeout: 62, survived: 36, noCoverage: 0, score: "88.31" },
  );
  assert.equal(survivors(mutants).length, 36);
});

test("invalid mutants are left out of the score, and NoCoverage is a survivor", () => {
  const [first] = parseReport(fixture);
  const mutants = (["Killed", "NoCoverage", "CompileError", "RuntimeError", "Ignored"] as const).map(
    (status): Mutant => ({ ...first!, status }),
  );
  assert.equal(summarize(mutants).total, 2);
  assert.equal(summarize(mutants).score, 50);
  assert.deepEqual(survivors(mutants).map((m) => m.status), ["NoCoverage"]);
  assert.equal(summarize([]).score, 0);
});

test("keys follow the spec", () => {
  const mutants = parseReport(fixture);
  const mutant = mutants.find((m) => m.id === "1")!;
  const hash = createHash("sha1").update("MILLISECONDS_A_YEAR * 12").digest("hex").slice(0, 8);
  assert.equal(mutantKey(mutant), `mutant:${source}:10:30:ArithmeticOperator:${hash}`);
  // The spec's key has no end position, so nested expressions that start together share one.
  assert.equal(new Set(mutants.map(mutantKey)).size, 302);
  const byId = (id: string) => mutants.find((m) => m.id === id)!;
  assert.equal(mutantKey(byId("162")), mutantKey(byId("166")));
});

test("a mutate range has 0-based columns", () => {
  const mutant = parseReport(fixture).find((m) => m.id === "1")!;
  assert.equal(mutateRange(mutant), `${source}:10:29-10:53`);
});

test("a file that is not a report is rejected", () => {
  assert.throws(() => parseReport("{}"), /Not a Stryker report/);
  assert.throws(() => parseReport('{"files":{"a.js":{}}}'), /no mutants array/);
  assert.throws(() => parseReport('{"files":{"a.js":{"mutants":[{"status":"Gone"}]}}}'), /invalid field/);
});

test("unusual arguments are quoted in Stryker's command", () => {
  assert.equal(commandLine("npx jest {tests} --coverage=false", ["a.js", "my dir/b.js"]), 'npx jest a.js "my dir/b.js" --coverage=false');
});

/** A stand-in for Stryker: it saves the config it got and writes the given report. */
function fakeStryker(t: TestContext, code = "fs.writeFileSync(config.jsonReporter.fileName, fs.readFileSync('report-source.json'));") {
  const dir = mkdtempSync(path.join(tmpdir(), "graveyard-stryker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const strykerBin = path.join(dir, "stryker.cjs");
  writeFileSync(
    strykerBin,
    `const fs = require('node:fs'); const config = JSON.parse(fs.readFileSync(process.argv[3], 'utf8')); ${code}`,
  );
  writeFileSync(path.join(dir, "report-source.json"), fixture);
  return {
    targetDir: dir,
    strykerBin,
    configPath: path.join(dir, "run", "stryker.config.json"),
    reportPath: path.join(dir, "run", "report.json"),
    testCommand: "npx jest {tests} --coverage=false",
    concurrency: 6,
    mutantTimeoutMs: 20_000,
    runTimeoutMs: 30_000,
  };
}

test("a unit run writes the config and returns the mutants and score", async (t) => {
  const options = fakeStryker(t);
  const result = await runUnit({ ...options, source, tests: ["test/plugin/duration.test.js"] });
  assert.equal(result.mutants.length, 308);
  assert.equal(result.score.survived, 36);
  assert.deepEqual(JSON.parse(readFileSync(options.configPath, "utf8")), {
    testRunner: "command",
    commandRunner: { command: "npx jest test/plugin/duration.test.js --coverage=false" },
    mutate: [source],
    coverageAnalysis: "off",
    concurrency: 6,
    timeoutMS: 20_000,
    reporters: ["json"],
    jsonReporter: { fileName: options.reportPath },
  });
});

test("a single-mutant run tests only the graveyard file and finds its own mutant", async (t) => {
  const options = fakeStryker(t);
  const graveyardFile = "test/plugin/duration.graveyard.test.js";
  const mutant = parseReport(fixture).find((m) => m.status === "Survived")!;
  assert.equal(await runSingleMutant({ ...options, mutant, graveyardFile }), "Survived");
  const config = JSON.parse(readFileSync(options.configPath, "utf8"));
  assert.deepEqual(config.mutate, [mutateRange(mutant)]);
  assert.equal(config.commandRunner.command, `npx jest ${graveyardFile} --coverage=false`);

  // Mutants 162 (killed) and 166 (survived) differ only in where they end.
  const nested = parseReport(fixture).find((m) => m.id === "166")!;
  assert.equal(await runSingleMutant({ ...options, mutant: nested, graveyardFile }), "Survived");

  const other = { ...mutant, replacement: "something else" };
  assert.equal(await runSingleMutant({ ...options, mutant: other, graveyardFile }), undefined);
});

test("a failed, silent or hung Stryker is an error, and an old report is not reused", async (t) => {
  const run = (options: ReturnType<typeof fakeStryker>) => runUnit({ ...options, source, tests: ["a.js"] });
  await assert.rejects(run(fakeStryker(t, "console.log('boom'); process.exit(1);")), /exit 1\):\s*boom/);
  await assert.rejects(run({ ...fakeStryker(t, "setTimeout(() => {}, 60000);"), runTimeoutMs: 1000 }), /timed out/);

  const silent = fakeStryker(t, "");
  await assert.rejects(run(silent), /Stryker failed/);
  writeFileSync(silent.reportPath, fixture);
  await assert.rejects(run(silent), /Stryker failed/);
  assert.equal(existsSync(silent.reportPath), false);

  await assert.rejects(run({ ...silent, strykerBin: undefined as unknown as string }), /not installed/);
});
