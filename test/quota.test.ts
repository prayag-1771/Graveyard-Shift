// Daily quotas and fallbacks. SPEC.md section 10. No network and no real model.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";
import { functionModel, type ScriptedModel } from "@future-agi/omega-core/testing";
import { allowanceReset } from "../src/agents/allowance.ts";
import { readWriterRecord } from "../src/agents/ladder.ts";
import { fallbackModel } from "../src/agents/models.ts";
import { ModelQuota, readModelUse, usedUpForMs } from "../src/agents/quota.ts";
import { DeferredError, RateLimitError } from "../src/agents/rateLimit.ts";
import { validateConfig } from "../src/config.ts";
import { killMutantJob, type KillMutantOptions } from "../src/jobs/killMutant.ts";
import { createNightLog } from "../src/log.ts";
import { listNights, runNight, type NightContext } from "../src/night.ts";
import { enqueueKillMutant, openQueue } from "../src/queue.ts";
import { writeMorningReport } from "../src/report/morningReport.ts";
import { ledgerPath, openLedger } from "../src/state/ledger.ts";
import { mutantKey } from "../src/tools/stryker.ts";
import { goodTest, makeTarget, mutant, triageReply, unit } from "./fixtures/kill-project.ts";
import { projectConfig } from "./fixtures/night-project.ts";
import { allJobs } from "./fixtures/night-project.ts";

test("a limit that ran out before the deferral was worked out is not a wait of 0 s", async (t) => {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  let time = 0;
  const quota = new ModelQuota(dir, createNightLog(dir), () => time);
  quota.takeOut("test:a", 200, undefined, "writer", ["test:a"]);
  time = 1000;
  assert.match(quota.deferral(["test:a"]).message, /^test:a rate-limited, retrying in 1 s$/);
});

const START = new Date(2026, 11, 23, 1, 0).getTime();

const daily = (delay = "44139s") =>
  new Error(
    '429 RESOURCE_EXHAUSTED {"violations": [{"quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier"}], ' +
      `"retryDelay": "${delay}"}`,
  );
const perMinute = (delay: number) =>
  new Error(`429 RESOURCE_EXHAUSTED {"quotaId": "GenerateRequestsPerMinute", "retryDelay": "${delay}s"}`);

const write = { content: "", toolCalls: [{ id: "w", name: "add_graveyard_test", arguments: { code: goodTest } }] };

/** A model that answers from a list; an Error in it is thrown. "done" once the list is empty. */
function model(id: string, ...replies: (Error | ReturnType<typeof triageReply> | typeof write | string)[]): ScriptedModel {
  return functionModel({
    id,
    respond: () => {
      const reply = replies.shift() ?? "done";
      if (reply instanceof Error) throw reply;
      return reply;
    },
  });
}
const writes = (id: string, ...first: Error[]) => model(id, ...first, write);

async function setup(t: TestContext) {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const nightDir = path.join(dir, "runs", "2026-12-23");
  const queue = openQueue(nightDir);
  enqueueKillMutant(queue, unit, mutant, "normal");
  const config = projectConfig(dir);
  config.writer = "omega";
  config.models = { triage: "test:t", writer: "test:a" };
  const context: NightContext = {
    config,
    night: "2026-12-23",
    nightDir,
    targetDir: path.join(dir, "work", "target"),
    queue,
    log: createNightLog(nightDir),
    spend: () => {},
    budgetUsd: 5,
    now: () => START,
  };
  const models: Record<string, ModelProvider> = { "test:t": model("test:t", triageReply("killable")) };
  const add = (...added: ScriptedModel[]) => {
    for (const entry of added) models[entry.id] = entry;
  };
  const newJob = (options: KillMutantOptions = {}) =>
    killMutantJob({ runMutant: async () => "Killed", createModel: (name) => models[name]!, ...options });
  const attempt = (job = newJob(), attempts = 0) =>
    job({ ...context.queue.list()[0]!, attempts }, context).then(
      (result) => ({ result, error: undefined }),
      (error: Error) => ({ result: undefined, error }),
    );
  const read = (file: string) => readFileSync(path.join(nightDir, file), "utf8");
  const log = () => read("night-shift.log");
  const quota = () => JSON.parse(read("quota.json"));
  return { dir, nightDir, context, config, models, add, newJob, attempt, log, quota };
}

test("a role is a model or a list; tirion only in triage", async (t) => {
  const { dir } = await setup(t);
  const raw = JSON.parse(readFileSync(path.join(dir, "graveyard.config.json"), "utf8"));
  raw.models = { ...raw.models, triage: "a:b" };
  assert.equal(typeof validateConfig(raw).models.triage, "string");
  raw.models = { triage: ["a:b", "tirion"], writer: ["a:b", "c:d"] };
  assert.deepEqual(validateConfig(raw).models, raw.models);
  raw.models.triage = "tirion";
  assert.equal(validateConfig(raw).models.triage, "tirion");
  for (const [writer, message] of [
    [[], /models\.writer: expected a non-empty array/],
    ["tirion", /models\.writer: "tirion" is allowed only in models\.triage/],
    [["a:b", "tirion"], /models\.writer\[1\]: "tirion" is allowed only/],
    [["a:b", 3], /models\.writer\[1\]: expected a "provider:model"/],
  ] as const) {
    assert.throws(() => validateConfig({ ...raw, models: { ...raw.models, writer } }), message);
  }
});

test("a per-day quota or a delay over an hour uses a model up", () => {
  assert.equal(usedUpForMs(daily()), 44_139_000);
  assert.equal(usedUpForMs(daily("30s")), 30_000);
  assert.equal(usedUpForMs(new Error('429 {"quotaId":"RequestsPerDay"}')), 3_600_000);
  assert.equal(usedUpForMs(new Error('429 RESOURCE_EXHAUSTED {"retryDelay": "3601s"}')), 3_601_000);
  assert.equal(usedUpForMs(new Error("wrapped", { cause: daily() })), 44_139_000);
  assert.equal(usedUpForMs(perMinute(34)), undefined);
  assert.equal(usedUpForMs(new Error("RESOURCE_EXHAUSTED")), undefined);
});

test("a per-day 429 moves the call on, and a restart remembers it", async (t) => {
  const { config, add, attempt, newJob, log, quota } = await setup(t);
  config.models.writer = ["test:a", "test:b"];
  const a = model("test:a", daily());
  const b = writes("test:b");
  add(a, b);
  assert.equal((await attempt()).result?.verdict, "killed");
  assert.equal(a.calls, 1);
  assert.equal(b.calls, 2);
  assert.deepEqual(quota(), { "test:a": START + 44_139_000 });
  const line = /test:a used up its daily quota until 13:15; writer now uses test:b/g;
  assert.equal(log().match(line)?.length, 1);

  // A new process reads quota.json: the used-up model is not asked again.
  const fresh = await setup(t);
  fresh.config.models.writer = ["test:a", "test:b"];
  writeFileSync(path.join(fresh.nightDir, "quota.json"), JSON.stringify(quota()));
  const again = model("test:a");
  fresh.add(again, writes("test:b"));
  assert.equal((await fresh.attempt(newJob({ createModel: (name) => fresh.models[name]! }))).result?.verdict, "killed");
  assert.equal(again.calls, 0);
  assert.doesNotMatch(fresh.log(), /used up/);
});

test("a per-minute limit moves the call to the next model", async (t) => {
  const { config, add, attempt, log, nightDir } = await setup(t);
  config.models.writer = ["test:a", "test:b"];
  const a = model("test:a", perMinute(30));
  const b = writes("test:b");
  add(a, b);
  assert.equal((await attempt()).error, undefined);
  assert.equal(a.calls, 1);
  assert.equal(b.calls, 2);
  assert.doesNotMatch(log(), /used up/);
  assert.equal(readModelUse(nightDir).get("test:b")?.calls, 2);
});

test("with every model limited the job is deferred by the shortest delay", async (t) => {
  const { config, add, attempt } = await setup(t);
  config.models.writer = ["test:a", "test:b"];
  add(model("test:a", perMinute(100)), model("test:b", perMinute(20)));
  const { error } = await attempt();
  assert.ok(error instanceof RateLimitError, String(error));
  assert.deepEqual([error.model, error.retryInMs], ["test:b", 20_000]);
});

test("tirion answers triage when the models before it are not free", async (t) => {
  const { config, add, newJob, attempt, context, nightDir } = await setup(t);
  config.models.triage = ["test:t", "tirion"];
  const t1 = model("test:t", daily());
  const writer = writes("test:a");
  add(t1, writer);
  const script = path.join(import.meta.dirname, "fixtures", "fake-tirion.cjs");
  const spent: number[] = [];
  context.spend = (usd) => spent.push(usd);
  const job = newJob({ tirion: { command: process.execPath, commandArgs: [script, "ok"] } });
  assert.equal((await attempt(job)).result?.verdict, "killed");

  const seen = JSON.parse(readFileSync(path.join(path.dirname(context.targetDir), "tirion-saw.json"), "utf8"));
  assert.equal(seen.args.join(" "), `--cd ${context.targetDir} --prompt - --mode ask --access workspace --format result-json`);
  assert.match(seen.task, /You triage one mutant[\s\S]*a - b/);
  assert.equal(seen.env.TIRION_BUILD_BASE_MODEL, config.tirion!.baseModel);
  assert.match(JSON.stringify(writer.requests[0]!.messages), /Hint: ask tirion/);
  assert.equal(readWriterRecord(nightDir, mutantKey(mutant)).costUsd, 0.25);
  assert.deepEqual(spent.map((usd) => usd.toFixed(2)), ["0.05"]);
  // Triage, then the review of the Omega writer's test.
  assert.equal(readModelUse(nightDir).get("tirion")?.calls, 2);
});

test("tirion's equivalent verdict is a triage answer", async (t) => {
  const { config, newJob, attempt } = await setup(t);
  config.models.triage = ["tirion"];
  const script = path.join(import.meta.dirname, "fixtures", "fake-tirion.cjs");
  const job = newJob({ tirion: { command: process.execPath, commandArgs: [script, "equivalent"] } });
  assert.deepEqual((await attempt(job)).result, { verdict: "equivalent", reason: "tirion says equivalent" });
});

test("with nothing free triage is skipped, and a mutant no writer kills is dead, not equivalent", async (t) => {
  const { dir, config, models, add, newJob } = await setup(t);
  const triage = model("test:t", daily());
  add(triage, functionModel({ id: "test:a", respond: () => "I give up" }) as ScriptedModel);
  const job = newJob({ createModel: (name) => models[name]! });
  writeFileSync(
    path.join(dir, "graveyard.config.json"),
    JSON.stringify({ ...JSON.parse(readFileSync(path.join(dir, "graveyard.config.json"), "utf8")), models: config.models }),
  );
  rmSync(path.join(dir, "runs"), { recursive: true, force: true });
  await runNight({
    config: projectConfig(dir),
    handlers: {
      "mutate-unit": async (item, { queue }) => void enqueueKillMutant(queue, unit, mutant, item.priority),
      "kill-mutant": job,
    },
    prepare: async () => {},
    retryMs: 1,
  });
  const nightDir = path.join(dir, "runs", listNights(path.join(dir, "runs"))[0]!);
  assert.equal(allJobs(nightDir).list({ kind: "kill-mutant" })[0]!.state, "dead");
  assert.equal(openLedger(ledgerPath(dir, "dayjs")).mutant(mutantKey(mutant))?.verdict, "dead");
  assert.equal(triage.calls, 1);
  const log = readFileSync(path.join(nightDir, "night-shift.log"), "utf8");
  assert.match(log, /triage skipped for math ArithmeticOperator at L1:33: no model free/);
});

test("a rung with no free model is skipped without using an attempt", async (t) => {
  const { config, add, attempt, context, log, nightDir } = await setup(t);
  config.ladder = ["omega:writer", "omega:writerStrong"];
  config.models.writerStrong = "test:s";
  const a = model("test:a", daily());
  const strong = writes("test:s");
  add(a, strong);
  // The only writer model runs out during the call: the next rung takes over in the same attempt.
  assert.equal((await attempt()).result?.verdict, "killed");
  assert.equal(a.calls, 1);
  assert.equal(strong.calls, 2);
  assert.equal(context.queue.list()[0]!.attempts, 0);
  assert.equal(readWriterRecord(nightDir, mutantKey(mutant)).writer, "omega:writerStrong");
  assert.match(log(), /attempt 1 for .*: writer omega:writerStrong/);
});

test("when no rung can run the job waits for the earliest model", async (t) => {
  const { config, add, attempt, nightDir, log } = await setup(t);
  config.ladder = ["omega:writer", "omega:writerStrong"];
  config.models.writerStrong = "test:s";
  writeFileSync(path.join(nightDir, "quota.json"), JSON.stringify({ "test:a": START + 7_200_000, "test:s": START + 5_000_000 }));
  const a = model("test:a");
  add(a, model("test:s"));
  const { error } = await attempt();
  assert.ok(error instanceof DeferredError, String(error));
  assert.deepEqual([error.model, error.retryInMs], ["test:s", 5_000_000]);
  assert.equal(a.calls, 0);
  assert.match(log(), /skipping writer omega:writer for .*: no model free/);
});

const fakeTirion = path.join(import.meta.dirname, "fixtures", "fake-tirion.cjs");
/** The mode is the second argument, so a test can change what the next run does. */
const standIn = () => ({ command: process.execPath, commandArgs: [fakeTirion, "allowance"] });
const RESET = new Date(2026, 11, 23, 5, 10).getTime();

test("the reset time is read, else the duration, else an hour", () => {
  const line = "error: quota exhausted; resets in 3h 50m (2026-12-23 05:10)";
  assert.equal(allowanceReset(line, START), RESET);
  const inFourHours = START + (3 * 60 + 50) * 60_000;
  for (const time of ["", " (soon)", " (2026-13-40 05:10)"]) {
    assert.equal(allowanceReset(`quota exhausted; resets in 3h 50m${time}`, START), inFourHours, time);
  }
  assert.equal(allowanceReset("error: quota exhausted", START), START + 3_600_000);
  assert.equal(allowanceReset("error: something broke", START), undefined);
});

test("tirion out of allowance: the next rung runs, a restart remembers, and it returns at the reset", async (t) => {
  const { config, context, add, newJob, attempt, log, quota, nightDir } = await setup(t);
  config.ladder = ["tirion", "omega:writer"];
  let clock = START;
  context.now = () => clock;
  const writer = model("test:a", write, "done", write, "done");
  add(writer);
  const tirion = standIn();
  // Surviving keeps the mutant uncommitted, so it can be tried again.
  const job = () => newJob({ tirion, runMutant: async () => "Survived" });
  const tirionCalls = () => readModelUse(nightDir).get("tirion")?.calls;

  assert.match((await attempt(job())).error!.message, /Survived/);
  assert.deepEqual(quota(), { tirion: RESET });
  assert.equal(writer.calls, 2);
  assert.match(log(), /tirion used up its allowance until 05:10; writer now uses test:a/);
  // The same first attempt went on to the next rung.
  assert.match(log(), /attempt 1 for .*: writer omega:writer\n/);

  // A new job reads quota.json: tirion is not run.
  clock = START + 3_600_000;
  await attempt(job());
  assert.equal(tirionCalls(), 1);
  assert.equal(writer.calls, 4);
  assert.equal(log().match(/tirion used up its allowance/g)?.length, 1);

  clock = RESET;
  tirion.commandArgs[1] = "ok";
  await attempt(job());
  assert.equal(tirionCalls(), 2);
  assert.equal(writer.calls, 4);
  assert.equal(readWriterRecord(nightDir, mutantKey(mutant)).writer, "tirion");
});

test("with no other rung the job waits for the reset, and no attempt is used", async (t) => {
  const { config, newJob, attempt } = await setup(t);
  config.ladder = ["tirion"];
  const { error } = await attempt(newJob({ tirion: standIn() }));
  // The night puts a deferred job back without using an attempt.
  assert.ok(error instanceof DeferredError, String(error));
  assert.deepEqual([error.model, error.retryInMs], ["tirion", RESET - START]);
});

test("triage skips a tirion that is out of allowance", async (t) => {
  const { config, add, newJob, attempt, log } = await setup(t);
  config.models.triage = ["tirion", "test:t"];
  const triage = model("test:t", triageReply("killable"));
  add(triage, writes("test:a"));
  assert.equal((await attempt(newJob({ tirion: standIn() }))).result?.verdict, "killed");
  assert.equal(triage.calls, 1);
  assert.match(log(), /tirion used up its allowance until 05:10; triage now uses test:t/);

  // With nothing else in the list, triage is skipped rather than waited for.
  const alone = await setup(t);
  alone.config.models.triage = "tirion";
  const writer = writes("test:a");
  alone.add(writer);
  const job = alone.newJob({ tirion: standIn(), createModel: (name) => alone.models[name]! });
  assert.equal((await alone.attempt(job)).result?.verdict, "killed");
  assert.match(alone.log(), /triage skipped for .*: no model free/);
});

test("the report lists the calls per model and when one was used up", async (t) => {
  const { dir, nightDir, context } = await setup(t);
  const quota = new ModelQuota(nightDir, context.log, () => START);
  quota.called("test:a");
  quota.called("test:a");
  quota.refused("test:a", daily(), "writer", ["test:a"]);
  quota.called("tirion");
  const md = readFileSync(writeMorningReport(nightDir, projectConfig(dir)).markdown, "utf8");
  assert.ok(md.includes("- Model test:a: 2 call(s), used up its daily quota at 01:00 until 13:15"), md);
  assert.ok(md.includes("- Model tirion: 1 call(s)"), md);
  assert.match(readFileSync(path.join(nightDir, "night-shift.log"), "utf8"), /writer now uses no model/);
});

test("a real provider's per-day answer uses it up and the next one is called", async (t) => {
  const { nightDir, context } = await setup(t);
  const asked: string[] = [];
  const provider = (name: string, respond: () => Response) => ({
    name,
    model: createProviderFromModel(name, {
      env: { GEMINI_API_KEY: "test-key" },
      retry: false,
      fetch: async (_url, init) => {
        asked.push((JSON.parse(String(init!.body)) as { model: string }).model);
        return respond();
      },
    }),
  });
  const exhausted = [
    {
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        details: [
          { violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] },
          { retryDelay: "44139s" },
        ],
      },
    },
  ];
  const answer = { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] };
  const quota = new ModelQuota(nightDir, context.log, () => START);
  const models = [
    provider("google:gemini-3.5-flash", () => new Response(JSON.stringify(exhausted), { status: 429 })),
    provider("google:gemini-3.8-flash", () => Response.json(answer)),
  ];
  const both = fallbackModel(models, quota, "writer", () => {});
  const response = await both.generate({ model: both.id, messages: [] } as never);
  assert.equal(response.content, "ok");
  assert.deepEqual(asked, ["gemini-3.5-flash", "gemini-3.8-flash"]);
  assert.equal(quota.isFree("google:gemini-3.5-flash"), false);
});
