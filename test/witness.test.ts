// Witness search. SPEC.md section 17. No network and no real model.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { TraceEvent } from "@future-agi/omega-core";
import { functionModel, type ScriptedModel } from "@future-agi/omega-core/testing";
import { parseProbes } from "../src/agents/prober.ts";
import { validateConfig } from "../src/config.ts";
import { killMutantJob, type KillMutantOptions } from "../src/jobs/killMutant.ts";
import { createNightLog } from "../src/log.ts";
import { listNights, runNight, type NightContext } from "../src/night.ts";
import { enqueueKillMutant, openQueue } from "../src/queue.ts";
import { writeMorningReport } from "../src/report/morningReport.ts";
import { ledgerPath, openLedger } from "../src/state/ledger.ts";
import { status } from "../src/tools/git.ts";
import { applyMutant, patchedSource, restoreMutant } from "../src/tools/mutantPatch.ts";
import { encode, readEvidence } from "../src/tools/probe.ts";
import { mutantKey, type Mutant } from "../src/tools/stryker.ts";
import { goodTest, makeTarget, mutant, triageReply, unit } from "./fixtures/kill-project.ts";
import { projectConfig } from "./fixtures/night-project.ts";

/** `a + b` in the fixture's source, at the columns a report gives (from 1, end exclusive). */
const at = (replacement: string): Mutant => ({
  ...mutant,
  replacement,
  location: { start: { line: 1, column: 43 }, end: { line: 1, column: 48 } },
});
const differs = at("a - b");
const same = at("b + a");

const probes = (imports = 'const { add } = require("../src/math.js");', code = "add(2, 3)") =>
  JSON.stringify({ imports: [imports], cases: [{ name: "sum", code }] });

type Model = ScriptedModel & { asked: () => string[] };

/** Answers from a list, repeating the last reply. */
function model(id: string, ...replies: (string | ReturnType<typeof triageReply> | object)[]): Model {
  const scripted = functionModel({
    id,
    respond: () => (replies.length > 1 ? replies.shift() : replies[0]) as string,
  });
  return Object.assign(scripted, { asked: () => scripted.requests.map((r) => JSON.stringify(r.messages)) });
}

const write = { content: "", toolCalls: [{ id: "w", name: "add_graveyard_test", arguments: { code: goodTest } }] };
const writer = () => model("writer-model", write, "done");

async function setup(t: TestContext) {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const targetDir = path.join(dir, "work", "target");
  const nightDir = path.join(dir, "runs", "2026-12-23");
  const queue = openQueue(nightDir);
  const config = projectConfig(dir);
  config.writer = "omega";
  const events: TraceEvent[] = [];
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
    trace: { record: (event) => void events.push(event) },
  };
  const run = (options: KillMutantOptions, survivor: Mutant) => {
    enqueueKillMutant(queue, unit, survivor, "normal");
    return killMutantJob({ runMutant: async () => "Killed", ...options })(queue.list()[0]!, context);
  };
  const source = () => readFileSync(path.join(targetDir, unit.source), "utf8");
  const log = () => readFileSync(path.join(nightDir, "night-shift.log"), "utf8");
  return { dir, targetDir, nightDir, config, context, events, spent, run, source, log };
}

test("the serializer keeps apart what JSON would merge", () => {
  const json = (value: unknown) => JSON.stringify(encode(value));
  const values = [
    ...[undefined, null, NaN, Infinity, -Infinity, -0, 0, "", "NaN", 1n, Symbol("s")],
    ...[new Date(0), new Date(NaN), "1970-01-01T00:00:00.000Z"],
    ...[new Map([[1, 2]]), new Set([1]), [1], [undefined], [null], {}, { a: undefined }],
    ...[/a/g, new RangeError("no"), () => 1],
  ];
  assert.equal(new Set(values.map(json)).size, values.length);
  assert.deepEqual(encode(new Date(0)), { $: "Date", value: "1970-01-01T00:00:00.000Z" });
  assert.deepEqual(encode(-0), { $: "-0" });
  assert.deepEqual(encode(new Map([[NaN, new Set([undefined])]])), {
    $: "Map",
    entries: [[{ $: "NaN" }, { $: "Set", values: [{ $: "undefined" }] }]],
  });
  assert.deepEqual(encode({ toJSON: () => [-Infinity] }), [{ $: "-Infinity" }]);
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  assert.deepEqual(encode(loop), { self: { $: "cycle" } });
});

test("a patch replaces the report's range, and the file comes back from HEAD", async (t) => {
  const { targetDir, nightDir, source } = await setup(t);
  // Line 10 of dayjs's duration plugin, at the columns its Stryker report gives.
  const line = "const MILLISECONDS_A_MONTH = MILLISECONDS_A_YEAR / 12";
  const reported = {
    ...mutant,
    replacement: "MILLISECONDS_A_YEAR * 12",
    location: { start: { line: 2, column: 30 }, end: { line: 2, column: 54 } },
  };
  assert.equal(patchedSource(`x\r\n${line}\r\n`, reported), `x\r\n${line.replace("/", "*")}\r\n`);
  const block = { ...mutant, replacement: "{}", location: { start: { line: 1, column: 3 }, end: { line: 2, column: 2 } } };
  assert.equal(patchedSource("f {\n}\n", block), "f {}\n");

  const original = source();
  await applyMutant(targetDir, nightDir, differs, "key");
  assert.equal(source(), original.replace("a + b", "a - b"));
  assert.deepEqual(JSON.parse(readFileSync(path.join(nightDir, "patch.json"), "utf8")), {
    file: unit.source,
    mutantKey: "key",
  });
  assert.equal(await restoreMutant(targetDir, nightDir), unit.source);
  assert.equal(source(), original);
  assert.equal(existsSync(path.join(nightDir, "patch.json")), false);
  assert.equal(await restoreMutant(targetDir, nightDir), undefined);
});

test("a leftover journal restores its file before the night starts", async (t) => {
  const { dir, targetDir, source } = await setup(t);
  const original = source();
  // A night that was killed and will not be resumed.
  const old = path.join(dir, "runs", "trial");
  mkdirSync(old, { recursive: true });
  await applyMutant(targetDir, old, differs, "key");
  let seen = "";
  await runNight({ config: projectConfig(dir), handlers: {}, prepare: async () => void (seen = source()) });
  assert.equal(seen, original);
  assert.equal(existsSync(path.join(old, "patch.json")), false);
  const night = listNights(path.join(dir, "runs"))[0]!;
  assert.match(readFileSync(path.join(dir, "runs", night, "night-shift.log"), "utf8"), /restored src\/math\.js/);
});

test("a witness skips triage and goes to the writer", async (t) => {
  const { config, targetDir, nightDir, events, spent, run, source, log } = await setup(t);
  config.models.prices = { "prober-model": { inputPerMillionUsd: 1, outputPerMillionUsd: 10 } };
  const original = source();
  const prober = model("prober-model", { content: probes(), usage: { inputTokens: 1000, outputTokens: 100 } });
  const triage = model("triage-model", triageReply("equivalent"));
  const writes = writer();
  const result = await run({ proberModel: prober, triageModel: triage, writerModel: writes }, differs);

  assert.equal(result?.verdict, "killed");
  assert.equal(triage.calls, 0);
  assert.deepEqual(readEvidence(nightDir, mutantKey(differs)), {
    witness: { case: "add(2, 3)", original: 5, mutant: -1 },
    cases: 1,
  });
  assert.match(writes.asked()[0]!, /on `add\(2, 3\)` the original gives `5`, the mutant gives `-1`/);
  assert.match(log(), /witness for math ArithmeticOperator at L1:43: add\(2, 3\)/);
  assert.deepEqual(spent, [0.002]);
  const agents = events.filter((e) => e.kind === "run.started").map((e) => (e.data as { agentId: string }).agentId);
  assert.deepEqual(agents, ["prober", "writer"]);
  assert.equal(source(), original);
  assert.deepEqual(await status(targetDir), []);
  assert.deepEqual(readdirSync(path.join(targetDir, "test", ".graveyard-probe")), []);
  assert.match(readFileSync(path.join(targetDir, ".git", "info", "exclude"), "utf8"), /^\.graveyard-probe\/$/m);
  assert.equal(existsSync(path.join(nightDir, "patch.json")), false);
});

test("with no difference after the rounds, triage hears the count and the ledger keeps it", async (t) => {
  const { dir, config } = await setup(t);
  const file = path.join(dir, "graveyard.config.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...raw, models: { ...config.models, prober: "test:prober" }, witness: { minCases: 3 } }));
  const prober = model("prober-model", probes());
  const triage = model("triage-model", triageReply("equivalent"));
  const job = killMutantJob({ proberModel: prober, triageModel: triage });
  await runNight({
    config: projectConfig(dir),
    handlers: {
      "mutate-unit": async (item, { queue }) => void enqueueKillMutant(queue, unit, same, item.priority),
      "kill-mutant": job,
    },
    prepare: async () => {},
  });

  assert.equal(prober.calls, 3);
  assert.doesNotMatch(prober.asked()[0]!, /earlierRounds/);
  assert.match(prober.asked()[2]!, /earlierRounds.*add\(2, 3\).*result.{1,10}5/);
  assert.match(triage.asked()[0]!, /3 probe cases found no difference/);
  const night = path.join(dir, "runs", listNights(path.join(dir, "runs"))[0]!);
  const entry = openLedger(ledgerPath(dir, "dayjs")).mutant(mutantKey(same));
  assert.deepEqual([entry?.verdict, entry?.probeCases, entry?.witness], ["equivalent", 3, undefined]);
  const report = readFileSync(writeMorningReport(night, projectConfig(dir)).markdown, "utf8");
  assert.match(report, /it is equivalent \(3 probe cases found no difference\)/);
});

test("a probe that fails on the original code is a round without a witness", async (t) => {
  const { config, nightDir, run, source } = await setup(t);
  config.witness = { rounds: 3, timeoutMs: 3000, minCases: 10 };
  const original = source();
  const prober = model(
    "prober-model",
    probes('const { add } = require("../src/nope.js");'),
    probes(undefined, "(() => { for (;;); })()"),
    probes(),
  );
  const result = await run(
    { proberModel: prober, triageModel: model("triage-model", "unused"), writerModel: writer() },
    differs,
  );
  assert.equal(result?.verdict, "killed");
  assert.match(prober.asked()[1]!, /failed on the original code.*Cannot find module/);
  assert.match(prober.asked()[2]!, /did not finish within 3000 ms on the original code/);
  // Only the round that ran on both versions is counted.
  assert.equal(readEvidence(nightDir, mutantKey(differs)).cases, 1);
  assert.equal(source(), original);
});

test("a case that throws only on the mutant is a witness", async (t) => {
  const { nightDir, run } = await setup(t);
  const broken = at("a.no.such");
  await run(
    { proberModel: model("prober-model", probes()), triageModel: model("t", "unused"), writerModel: writer() },
    broken,
  );
  const { witness } = readEvidence(nightDir, mutantKey(broken));
  assert.equal(witness?.original, 5);
  assert.equal((witness?.mutant as { threw: string }).threw, "TypeError");
});

test("an unreadable reply is a round, and the prober is told", async (t) => {
  const { run } = await setup(t);
  const prober = model("prober-model", "no idea", probes());
  await run({ proberModel: prober, triageModel: model("t", "unused"), writerModel: writer() }, differs);
  assert.match(prober.asked()[1]!, /not the JSON object asked for/);
  for (const text of ["null", "{}", '{"cases":[{"name":"a"}]}', '{"imports":[1],"cases":[{"name":"a","code":"1"}]}']) {
    assert.throws(() => parseProbes(text), /not the JSON object/, text);
  }
  const many = Array.from({ length: 40 }, () => ({ name: "a", code: "1" }));
  assert.equal(parseProbes(JSON.stringify({ cases: many })).cases.length, 30);
});

test("the prober is an optional role, and the witness limits have defaults", () => {
  const raw = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "graveyard.config.json"), "utf8"));
  raw.models = { triage: "a:b", writer: "a:b" };
  delete raw.ladder;
  delete raw.witness;
  assert.equal(validateConfig(raw).models.prober, undefined);
  raw.models.prober = ["a:b", "c:d"];
  assert.deepEqual(validateConfig(raw).models.prober, ["a:b", "c:d"]);
  assert.deepEqual(validateConfig({ ...raw, witness: {} }).witness, { rounds: 3, timeoutMs: 120_000, minCases: 10 });
  assert.throws(() => validateConfig({ ...raw, witness: { rounds: 0 } }), /witness\.rounds/);
  assert.throws(() => validateConfig({ ...raw, witness: { timeoutMs: 1.5 } }), /witness\.timeoutMs/);
  raw.models.prober = ["tirion"];
  assert.throws(() => validateConfig(raw), /"tirion" is allowed only in models\.triage/);
});
