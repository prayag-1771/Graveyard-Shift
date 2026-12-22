// The ledger, incremental nights and the writer ladder. No Stryker or model is run.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { JsonObject } from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { pickWriter, readWriterRecord } from "../src/agents/ladder.ts";
import { validateConfig } from "../src/config.ts";
import { killMutantJob } from "../src/jobs/killMutant.ts";
import { mutateUnitJob } from "../src/jobs/mutateUnit.ts";
import { rescoreUnitJob } from "../src/jobs/rescoreUnit.ts";
import { createNightLog } from "../src/log.ts";
import { decideScan, runNight, type Handlers, type NightContext } from "../src/night.ts";
import { enqueueKillMutant, mutantOf, openQueue } from "../src/queue.ts";
import { sourceHash, testsHash } from "../src/state/hashes.ts";
import { ledgerPath, openLedger, type UnitScan } from "../src/state/ledger.ts";
import { mutantKey } from "../src/tools/stryker.ts";
import { goodTest, makeTarget, mutant, triageModel, unit } from "./fixtures/kill-project.ts";
import { makeProject, projectConfig } from "./fixtures/night-project.ts";

function project(t: TestContext, units: string[]): string {
  const dir = makeProject(units);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const score = { total: 1, killed: 0, timeout: 0, survived: 1, noCoverage: 0, score: 0 };
const scan = (key: string, source: string, tests: string): UnitScan => ({
  type: "unit-scan",
  key,
  sourceHash: source,
  testsHash: tests,
  night: "n",
  mutants: 1,
  survivors: 1,
  score,
});

test("the hashes cover the source, and the tests with the graveyard file in path order", (t) => {
  const dir = project(t, ["a"]);
  const tested = { name: "a", source: "a.js", tests: ["test/z.test.js", "test/b.test.js"] };
  mkdirSync(path.join(dir, "test"));
  for (const [file, text] of [["a.js", "source"], ["test/z.test.js", "Z"], ["test/b.test.js", "B"]] as const) {
    writeFileSync(path.join(dir, file), text);
  }
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const template = "{testDir}/{name}.graveyard.test.js";
  assert.equal(sourceHash(dir, tested), sha("source"));
  assert.equal(testsHash(dir, tested, template), sha("BZ"));
  writeFileSync(path.join(dir, "test", "a.graveyard.test.js"), "G");
  assert.equal(testsHash(dir, tested, template), sha("GBZ"));
});

test("a scan is full, without equivalents, or only retries", () => {
  const previous = scan("a.js", "s", "t");
  assert.equal(decideScan(undefined, { sourceHash: "s", testsHash: "t" }).scan, "full");
  assert.equal(decideScan(previous, { sourceHash: "new", testsHash: "new" }).scan, "full");
  assert.equal(decideScan(previous, { sourceHash: "s", testsHash: "new" }).scan, "rescan");
  assert.equal(decideScan(previous, { sourceHash: "s", testsHash: "t" }).scan, "retry");
});

test("a torn line is skipped and reported, and later entries stay readable", (t) => {
  const file = ledgerPath(project(t, ["a"]), "dayjs");
  const first = openLedger(file);
  first.append(scan("a.js", "old", "t"));
  first.append(scan("a.js", "new", "t"));
  appendFileSync(file, '{"type":"unit-scan","key":"b.js","sour');

  const warnings: string[] = [];
  const second = openLedger(file, (message) => warnings.push(message));
  assert.equal(second.unit("a.js")?.sourceHash, "new");
  assert.equal(second.unit("b.js"), undefined);
  assert.deepEqual(warnings, ["skipped unreadable line 3 of the ledger"]);
  second.append(scan("c.js", "s", "t"));
  assert.equal(openLedger(file).unit("c.js")?.sourceHash, "s");
  assert.equal(openLedger(file).unit("a.js")?.sourceHash, "new");
});

test("the ladder, the retry age and the strong writer are validated", (t) => {
  const raw = JSON.parse(readFileSync(path.join(project(t, ["a"]), "graveyard.config.json"), "utf8"));
  const ladder = ["tirion", "omega:writer", "omega:writerStrong"];
  assert.throws(() => validateConfig({ ...raw, ladder }), /models\.writerStrong: missing/);
  raw.models.writerStrong = "google:strong";
  const config = validateConfig({ ...raw, ladder, ledger: {} });
  assert.deepEqual(config.ladder, ladder);
  assert.equal(config.ledger?.retryDeadAfterDays, 7);
  assert.throws(() => validateConfig({ ...raw, ladder: ["gpt"] }), /ladder\[0\]/);
  assert.throws(() => validateConfig({ ...raw, ledger: { retryDeadAfterDays: -1 } }), /retryDeadAfterDays/);
  assert.throws(() => validateConfig({ ...raw, target: { ...raw.target, name: "../x" } }), /target\.name/);

  assert.deepEqual([1, 2, 3, 4].map((n) => pickWriter(config, n)), [...ladder, "omega:writerStrong"]);
  assert.equal(pickWriter({ writer: "omega" }, 2), "omega:writer");
  assert.equal(pickWriter({ writer: "tirion" }, 3), "tirion");
});

test("attempts 1 to 3 go up the ladder, and the writer and cost are recorded", async (t) => {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const nightDir = path.join(dir, "runs", "n1");
  const config = projectConfig(dir);
  config.ladder = ["tirion", "omega:writer", "omega:writerStrong"];
  config.models.writerStrong = "google:strong";
  config.models.prices = { strong: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } };
  const usage = { inputTokens: 1_000_000, outputTokens: 0 };
  const writes = (id: string) =>
    scriptedModel({
      id,
      turns: [{ content: "", usage, toolCalls: [{ id: "w", name: "write_graveyard_test", arguments: { code: goodTest } }] }, "done"],
    });
  const writer = writes("plain");
  const strong = writes("strong");
  const queue = openQueue(nightDir);
  enqueueKillMutant(queue, unit, mutant, "normal");
  const context: NightContext = {
    config,
    night: "n1",
    nightDir,
    targetDir: path.join(dir, "work", "target"),
    queue,
    log: createNightLog(nightDir),
    spend: () => {},
    budgetUsd: 5,
  };
  const script = path.join(import.meta.dirname, "fixtures", "fake-tirion.cjs");
  const seen: (string | undefined)[] = [];
  for (const attempts of [0, 1, 2]) {
    const job = killMutantJob({
      triageModel: triageModel(),
      writerModel: writer,
      writerStrongModel: strong,
      tirion: { command: process.execPath, commandArgs: [script, "ok"] },
      runMutant: async () => "Survived",
    });
    await assert.rejects(job({ ...queue.list()[0]!, attempts }, context), /Survived/);
    seen.push(readWriterRecord(nightDir, mutantKey(mutant)).writer);
    assert.equal(writer.calls, attempts >= 1 ? 2 : 0);
    assert.equal(strong.calls, attempts >= 2 ? 2 : 0);
  }
  assert.deepEqual(seen, config.ladder);
  assert.equal(readWriterRecord(nightDir, mutantKey(mutant)).costUsd, 1);
  assert.ok(existsSync(path.join(dir, "work", "tirion-saw.json")));
});

test("a second night on an unchanged repo scans nothing; changes and old dead mutants are picked up", async (t) => {
  const dir = project(t, ["a"]);
  const targetDir = path.join(dir, "work", "target");
  mkdirSync(path.join(targetDir, "src"), { recursive: true });
  mkdirSync(path.join(targetDir, "test"));
  writeFileSync(path.join(targetDir, "src", "a.js"), "source\n");
  writeFileSync(path.join(targetDir, "test", "a.test.js"), "test\n");
  // Three survivors, on lines 1 to 3; each run is noted in scans.txt.
  const survivors = [1, 2, 3].map((line) => ({
    id: String(line),
    mutatorName: "BooleanLiteral",
    replacement: "false",
    location: { start: { line, column: 1 }, end: { line, column: 5 } },
    status: "Survived",
  }));
  const strykerBin = path.join(dir, "stryker.cjs");
  writeFileSync(
    strykerBin,
    `const fs = require('node:fs'); const c = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
     fs.appendFileSync(${JSON.stringify(path.join(dir, "scans.txt"))}, 'scan\\n');
     fs.writeFileSync(c.jsonReporter.fileName, ${JSON.stringify(JSON.stringify({ files: { "src/a.js": { mutants: survivors } } }))});`,
  );
  const scans = () => readFileSync(path.join(dir, "scans.txt"), "utf8").trim().split("\n").length;

  let tried: number[] = [];
  let killsDead = false;
  const handlers: Handlers = {
    "mutate-unit": mutateUnitJob({ strykerBin }),
    "kill-mutant": async (item): Promise<JsonObject> => {
      const { line } = mutantOf(item).location.start;
      tried.push(line);
      if (line === 1) return { verdict: "equivalent", reason: "same" };
      if (line === 3 && !killsDead) throw new Error("survived again");
      return { verdict: "killed", commit: `c${line}` };
    },
    "rescore-unit": rescoreUnitJob({ strykerBin }),
  };
  const started = Date.now();
  const oneAm = new Date(2026, 11, 1, 1, 0).getTime();
  const night = async (name: string, day: number) => {
    tried = [];
    const from = oneAm + day * 24 * 60 * 60_000;
    await runNight({
      config: projectConfig(dir),
      night: name,
      handlers,
      prepare: async () => {},
      now: () => from + (Date.now() - started),
      retryMs: 1,
    });
    return readFileSync(path.join(dir, "runs", name, "night-shift.log"), "utf8");
  };
  const ledger = () => openLedger(ledgerPath(dir, "dayjs"));

  assert.match(await night("n1", 0), /a: full scan \(no earlier scan\)/);
  assert.deepEqual(tried, [1, 2, 3, 3, 3]);
  assert.equal(ledger().unit("src/a.js")?.survivors, 3);
  const dead = ledger().mutants().find((entry) => entry.verdict === "dead")!;
  assert.deepEqual([dead.attempts, dead.reason, dead.costUsd, dead.night], [3, "survived again", 0, "n1"]);
  // The first scan and the rescore of the committed unit.
  assert.equal(scans(), 2);

  assert.match(await night("n2", 1), /a: no scan \(nothing changed\)\n/);
  assert.deepEqual(tried, []);
  assert.equal(scans(), 2);

  killsDead = true;
  assert.match(await night("n3", 10), /a: no scan \(nothing changed\), retrying 1 dead mutant\(s\)/);
  assert.deepEqual(tried, [3]);
  assert.equal(ledger().mutant(dead.key)?.verdict, "killed");
  // Only the rescore, against the baseline taken from the ledger.
  assert.equal(scans(), 3);
  assert.ok(JSON.parse(readFileSync(path.join(dir, "runs", "n3", "scores.json"), "utf8")).a.after);

  writeFileSync(path.join(targetDir, "test", "a.test.js"), "another test\n");
  assert.match(await night("n4", 11), /a: scan without known-equivalent mutants \(the tests changed\)/);
  assert.deepEqual(tried, [2, 3]);

  writeFileSync(path.join(targetDir, "src", "a.js"), "changed\n");
  assert.match(await night("n5", 12), /a: full scan \(the source changed\)/);
  assert.deepEqual(tried, [1, 2, 3]);

  // A night run again under the same name keeps its decisions, whatever changed meanwhile.
  writeFileSync(path.join(targetDir, "src", "a.js"), "changed again\n");
  await night("n5", 12);
  assert.deepEqual(tried, []);
});
