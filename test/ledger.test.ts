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
import { unitHashes } from "../src/state/hashes.ts";
import { ledgerPath, openLedger, type UnitScan } from "../src/state/ledger.ts";
import { git } from "../src/tools/git.ts";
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
  survivors: [],
  score,
});

test("the hashes cover the source, and the tests with the graveyard file in path order", async (t) => {
  const dir = project(t, ["a"]);
  const tested = { name: "a", source: "a.js", tests: ["test/z.test.js", "test/b.test.js"] };
  mkdirSync(path.join(dir, "test"));
  for (const [file, text] of [["a.js", "source"], ["test/z.test.js", "Z"], ["test/b.test.js", "B"]] as const) {
    writeFileSync(path.join(dir, file), text);
  }
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const template = "{testDir}/{name}.graveyard.test.js";
  assert.deepEqual(await unitHashes(dir, tested, template), { sourceHash: sha("source"), testsHash: sha("BZ") });
  writeFileSync(path.join(dir, "test", "a.graveyard.test.js"), "G");
  assert.equal((await unitHashes(dir, tested, template)).testsHash, sha("GBZ"));

  // At a commit, what the working tree holds since does not count.
  await commitBase(dir, "base");
  writeFileSync(path.join(dir, "a.js"), "changed");
  rmSync(path.join(dir, "test", "a.graveyard.test.js"));
  assert.deepEqual(await unitHashes(dir, tested, template, "HEAD"), { sourceHash: sha("source"), testsHash: sha("GBZ") });
});

test("a scan is full, without equivalents, or only retries", () => {
  const previous = scan("a.js", "s", "t");
  assert.equal(decideScan(undefined, { sourceHash: "s", testsHash: "t" }).scan, "full");
  assert.equal(decideScan(previous, { sourceHash: "new", testsHash: "new" }).scan, "full");
  assert.equal(decideScan(previous, { sourceHash: "s", testsHash: "new" }).scan, "rescan");
  assert.equal(decideScan(previous, { sourceHash: "s", testsHash: "t" }).scan, "retry");
  // An entry of the older version only counted its survivors.
  assert.equal(decideScan({ ...previous, survivors: 3 }, { sourceHash: "s", testsHash: "t" }).scan, "full");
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
  second.append({ ...scan("old.js", "s", "t"), survivors: 2 });
  assert.equal(openLedger(file).unit("old.js")?.survivors, 2);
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
      turns: [{ content: "", usage, toolCalls: [{ id: "w", name: "add_graveyard_test", arguments: { code: goodTest } }] }, "done"],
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

/** Commits everything in `repo` and moves the fork's base branch there, as a merge would. */
async function commitBase(repo: string, message: string): Promise<void> {
  if (!existsSync(path.join(repo, ".git"))) {
    await git(repo, ["init", "--quiet", "--initial-branch=main"]);
    await git(repo, ["config", "user.name", "Night Crew"]);
    await git(repo, ["config", "user.email", "crew@example.invalid"]);
    await git(repo, ["config", "core.autocrlf", "false"]);
  }
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "--quiet", "--allow-empty", "-m", message]);
  await git(repo, ["update-ref", "refs/remotes/origin/dev", "HEAD"]);
}

/** A project with three surviving mutants, on lines 1 to 3, and fake kill jobs. */
async function incremental(t: TestContext) {
  const dir = project(t, ["a"]);
  const targetDir = path.join(dir, "work", "target");
  mkdirSync(path.join(targetDir, "src"), { recursive: true });
  mkdirSync(path.join(targetDir, "test"));
  writeFileSync(path.join(targetDir, "src", "a.js"), "source\n");
  writeFileSync(path.join(targetDir, "test", "a.test.js"), "test\n");
  await commitBase(targetDir, "first");
  // Each Stryker run is noted in scans.txt.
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

  const run = { tried: [] as number[], killsDead: false };
  const handlers: Handlers = {
    "mutate-unit": mutateUnitJob({ strykerBin }),
    "kill-mutant": async (item): Promise<JsonObject> => {
      const { line } = mutantOf(item).location.start;
      run.tried.push(line);
      if (line === 1) return { verdict: "equivalent", reason: "same" };
      if (line === 3 && !run.killsDead) throw new Error("survived again");
      return { verdict: "killed", commit: `c${line}` };
    },
    "rescore-unit": rescoreUnitJob({ strykerBin }),
  };
  const started = Date.now();
  const oneAm = new Date(2026, 11, 1, 1, 0).getTime();
  const night = async (name: string, day: number, options: { handlers?: Handlers; ledger?: string } = {}) => {
    run.tried = [];
    const from = oneAm + day * 24 * 60 * 60_000;
    await runNight({
      config: projectConfig(dir),
      night: name,
      handlers,
      prepare: async () => {},
      now: () => from + (Date.now() - started),
      until: "08:30",
      retryMs: 1,
      ...options,
    });
    return readFileSync(path.join(dir, "runs", name, "night-shift.log"), "utf8");
  };
  const ledger = (name?: string) => openLedger(ledgerPath(dir, "dayjs", name));
  /** The pull request with this mutant's test is merged: its trailer reaches the base branch. */
  const merge = (line: number) => {
    const entry = ledger().mutants().find((e) => e.mutant.location.start.line === line)!;
    return commitBase(targetDir, `test: squashed\n\n* test(a): kill\n\nMutant-Id: ${entry.key}`);
  };
  return { dir, targetDir, handlers, run, scans, night, ledger, merge };
}

const retried = (unattempted: number, unmerged: number, dead: number) =>
  new RegExp(
    `a: no scan \\(nothing changed\\): re-enqueued ${unattempted} never attempted, ` +
      `${unmerged} killed but not on the base branch, ${dead} dead\\n`,
  );

test("a second night on an unchanged repo scans nothing; only unsettled mutants are tried again", async (t) => {
  const { dir, targetDir, run, scans, night, ledger, merge } = await incremental(t);

  assert.match(await night("n1", 0), /a: full scan \(no earlier scan\)/);
  assert.deepEqual(run.tried, [1, 2, 3, 3, 3]);
  const listed = ledger().unit("src/a.js")!.survivors;
  assert.ok(Array.isArray(listed));
  assert.deepEqual(listed.map((m) => [m.location.start.line, m.replacement, m.status]), [
    [1, "false", "Survived"],
    [2, "false", "Survived"],
    [3, "false", "Survived"],
  ]);
  const dead = ledger().mutants().find((entry) => entry.verdict === "dead")!;
  assert.deepEqual([dead.attempts, dead.reason, dead.costUsd, dead.night], [3, "survived again", 0, "n1"]);
  // The first scan and the rescore of the committed unit.
  assert.equal(scans(), 2);

  // The kill of line 2 was never merged; the dead mutant is too recent.
  assert.match(await night("n2", 1), retried(0, 1, 0));
  assert.deepEqual(run.tried, [2]);
  // The rescore of the retried kill, against the baseline taken from the ledger.
  assert.equal(scans(), 3);
  assert.ok(JSON.parse(readFileSync(path.join(dir, "runs", "n2", "scores.json"), "utf8")).a.after);

  await merge(2);
  assert.match(await night("n3", 2), retried(0, 0, 0));
  assert.deepEqual(run.tried, []);
  assert.equal(scans(), 3);

  run.killsDead = true;
  assert.match(await night("n4", 10), retried(0, 0, 1));
  assert.deepEqual(run.tried, [3]);
  assert.equal(ledger().mutant(dead.key)?.verdict, "killed");
  await merge(3);

  // Uncommitted edits are not on the base branch, so they change nothing.
  writeFileSync(path.join(targetDir, "test", "a.test.js"), "another test\n");
  assert.match(await night("n5", 11), retried(0, 0, 0));
  await commitBase(targetDir, "edit the tests");
  assert.match(await night("n6", 11), /a: scan without known-equivalent mutants \(the tests changed\)/);
  assert.deepEqual(run.tried, [2, 3]);

  writeFileSync(path.join(targetDir, "src", "a.js"), "changed\n");
  await commitBase(targetDir, "edit the source");
  assert.match(await night("n7", 12), /a: full scan \(the source changed\)/);
  assert.deepEqual(run.tried, [1, 2, 3]);

  // A night run again under the same name keeps its decisions, whatever changed meanwhile.
  writeFileSync(path.join(targetDir, "src", "a.js"), "changed again\n");
  await commitBase(targetDir, "edit again");
  await night("n7", 12);
  assert.deepEqual(run.tried, []);
});

test("survivors a night never attempted are tried by the next one, without a scan", async (t) => {
  const { handlers, run, scans, night } = await incremental(t);
  await night("cut", 0, { handlers: { "mutate-unit": handlers["mutate-unit"]! } });
  run.killsDead = true;
  assert.match(await night("next", 1), retried(3, 0, 0));
  assert.deepEqual(run.tried, [1, 2, 3]);
  // The first scan and the rescore.
  assert.equal(scans(), 2);
});

test("an old entry that only counted its survivors brings a full scan", async (t) => {
  const { run, night, ledger } = await incremental(t);
  run.killsDead = true;
  await night("n1", 0);
  const entry = ledger().unit("src/a.js")!;
  ledger().append({ ...entry, survivors: 3 });
  assert.match(await night("n2", 1), /a: full scan \(the last scan has no survivor list\)/);
  assert.deepEqual(run.tried, [1, 2, 3]);
});

test("a named ledger starts from nothing and leaves the real one untouched", async (t) => {
  const { dir, run, night, ledger } = await incremental(t);
  run.killsDead = true;
  await night("n1", 0);
  const real = readFileSync(ledgerPath(dir, "dayjs"), "utf8");
  assert.match(await night("trial", 1, { ledger: "trial.1" }), /a: full scan \(no earlier scan\)/);
  assert.equal(readFileSync(ledgerPath(dir, "dayjs"), "utf8"), real);
  assert.equal(ledger("trial.1").mutants().length, 3);
  assert.equal(path.basename(ledgerPath(dir, "dayjs", "trial.1")), "trial.1.jsonl");

  for (const name of ["", ".hidden", "..", "a/b", "a\\b", "x".repeat(65)]) {
    await assert.rejects(night("bad", 2, { ledger: name }), /--ledger may hold/, name);
  }
  assert.equal(existsSync(path.join(dir, "runs", "bad")), false);
});
