// Provider outages defer a job without using an attempt. SPEC.md section 10.
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createProviderFromModel } from "@future-agi/omega-core";
import { functionModel, scriptedModel } from "@future-agi/omega-core/testing";
import { isOutage, OutageError, outageDelayMs, readOutages } from "../src/agents/outage.ts";
import { tirionWriter } from "../src/agents/tirionWriter.ts";
import { killMutantJob, type KillMutantOptions } from "../src/jobs/killMutant.ts";
import { createNightLog } from "../src/log.ts";
import { listNights, runNight, type NightContext } from "../src/night.ts";
import { enqueueKillMutant, openQueue } from "../src/queue.ts";
import { mutantKey } from "../src/tools/stryker.ts";
import { goodTest, graveyardFile, makeTarget, mutant, triageModel, triageReply, unit } from "./fixtures/kill-project.ts";
import { projectConfig } from "./fixtures/night-project.ts";
import { allJobs } from "./fixtures/night-project.ts";

const busy = () => new Error("503 UNAVAILABLE: This model is currently experiencing high demand");
const write = { content: "", toolCalls: [{ id: "w", name: "write_graveyard_test", arguments: { code: goodTest } }] };

test("every form of outage is recognised", () => {
  const outages: unknown[] = [
    ...[500, 502, 503, 504].map((status) => Object.assign(new Error("no"), { status })),
    Object.assign(new Error("no"), { statusCode: 503 }),
    ...["UNAVAILABLE", "INTERNAL", "DEADLINE_EXCEEDED"].map((status) => Object.assign(new Error("no"), { status })),
    ...["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "MODEL_STREAM_STALLED"].map((code) =>
      Object.assign(new Error("no"), { code }),
    ),
    new TypeError("fetch failed"),
    new Error("wrapped", { cause: Object.assign(new Error("socket"), { code: "ECONNRESET" }) }),
    new AggregateError([Object.assign(new Error("a"), { code: "ECONNREFUSED" })], "all failed"),
    busy(),
    ...[
      "HTTP 500",
      "Model provider google:x failed: 502 {}",
      "504 Gateway Timeout",
      '{"status": "INTERNAL"}',
      "DEADLINE_EXCEEDED",
      "getaddrinfo EAI_AGAIN host",
      "connect ETIMEDOUT 1.2.3.4:443",
      "Model stream stalled: google:x sent no first byte of its streamed answer within 60 s",
    ].map((message) => new Error(message)),
  ];
  for (const error of outages) assert.equal(isOutage(error), true, String((error as Error).message));

  const others: unknown[] = [
    ...["expected 500 to equal 200", "an internal error in the test", "model down", "HTTP 404"].map((m) => new Error(m)),
    Object.assign(new Error("bad request"), { status: 400 }),
    // Both a rate limit and an outage: it is handled as a rate limit.
    new Error("429 RESOURCE_EXHAUSTED, service UNAVAILABLE"),
    Object.assign(new Error("UNAVAILABLE"), { status: 429 }),
    "503 UNAVAILABLE",
    undefined,
  ];
  for (const error of others) assert.equal(isOutage(error), false, String(error));
});

test("a real provider's 503 answer and unreachable host are outages", async () => {
  const provider = (fetch: typeof globalThis.fetch) =>
    createProviderFromModel("google:gemini-3.5-flash", { env: { GEMINI_API_KEY: "test-key" }, retry: false, fetch });
  const body = [{ error: { code: 503, status: "UNAVAILABLE", message: "high demand" } }];
  for (const fetch of [
    async () => new Response(JSON.stringify(body), { status: 503 }),
    async () => Promise.reject(new TypeError("fetch failed")),
  ]) {
    const model = provider(fetch);
    await assert.rejects(model.generate({ model: model.id, messages: [] } as never), (error) => isOutage(error));
  }
});

test("the backoff doubles from 30 s and stops at 15 minutes", () => {
  const seconds = [1, 2, 3, 4, 5, 6, 7, 9].map((count) => outageDelayMs(count) / 1000);
  assert.deepEqual(seconds, [30, 60, 120, 240, 480, 900, 900, 900]);
});

async function setup(t: TestContext) {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const nightDir = path.join(dir, "runs", "2026-12-23");
  const queue = openQueue(nightDir);
  enqueueKillMutant(queue, unit, mutant, "normal");
  const context: NightContext = {
    config: projectConfig(dir),
    night: "2026-12-23",
    nightDir,
    targetDir: path.join(dir, "work", "target"),
    queue,
    log: createNightLog(nightDir),
    spend: () => {},
    budgetUsd: 5,
  };
  const key = mutantKey(mutant);
  /** One run of the job; returns what it threw. */
  const attempt = async (options: KillMutantOptions) => {
    const job = killMutantJob({ runMutant: async () => "Killed", ...options });
    return job(context.queue.list()[0]!, context).then(
      () => undefined,
      (error: Error) => error,
    );
  };
  return { dir, nightDir, context, key, attempt, count: () => readOutages(nightDir, key) };
}

const delayOf = (error: Error | undefined) => {
  assert.ok(error instanceof OutageError, String(error));
  return error.retryInMs / 1000;
};

test("the 10th deferral in a row is a failed attempt, and the count starts over", async (t) => {
  const { attempt, count } = await setup(t);
  const triage = triageModel();
  const writer = functionModel({
    id: "writer-model",
    respond: () => {
      throw busy();
    },
  });
  const options = { triageModel: triage, writerModel: writer };
  const delays: number[] = [];
  for (let i = 0; i < 9; i++) delays.push(delayOf(await attempt(options)));
  assert.deepEqual(delays, [30, 60, 120, 240, 480, 900, 900, 900, 900]);
  // The checkpoint stayed, so triage ran once.
  assert.equal(triage.calls, 1);

  const tenth = await attempt(options);
  assert.ok(!(tenth instanceof OutageError));
  assert.equal(tenth?.message, "provider unavailable");
  assert.equal(count(), 0);
});

test("the count survives reopening the queue; only a completed step or a failure resets it", async (t) => {
  const { nightDir, context, attempt, count } = await setup(t);
  const replies: ("busy" | "write" | "broken")[] = ["busy", "busy", "write", "busy", "broken"];
  const writer = functionModel({
    id: "writer-model",
    respond: () => {
      const next = replies.shift();
      if (next === "write") return write;
      throw next === "busy" ? busy() : new Error("model down");
    },
  });
  const options = { triageModel: triageModel(), writerModel: writer };

  assert.equal(delayOf(await attempt(options)), 30);
  // As after a restart.
  context.queue.close?.();
  context.queue = openQueue(nightDir);
  assert.equal(delayOf(await attempt(options)), 60);
  assert.equal(count(), 2);

  // One call succeeds, the next finds the provider busy again: the step did not complete.
  assert.equal(delayOf(await attempt(options)), 120);
  assert.equal(count(), 3);

  assert.match((await attempt(options))!.message, /model down/);
  assert.equal(count(), 0);
});

test("a completed step ends a run of outages", async (t) => {
  const { attempt, count } = await setup(t);
  const triage = scriptedModel({ id: "triage-model", turns: [busy(), triageReply("killable")] });
  const writer = scriptedModel({ id: "writer-model", turns: [busy()] });
  const options = { triageModel: triage, writerModel: writer };
  assert.equal(delayOf(await attempt(options)), 30);
  // Triage completes, so the writer's outage is the first again.
  assert.equal(delayOf(await attempt(options)), 30);
  assert.equal(count(), 1);
});

test("a 503 in the night defers the job without using an attempt and is logged once", async (t) => {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const triage = scriptedModel({ id: "triage-model", turns: [busy(), triageReply("killable")] });
  const writer = scriptedModel({ id: "writer-model", turns: [busy(), busy(), write, "done"] });
  const job = killMutantJob({
    triageModel: triage,
    writerModel: writer,
    runMutant: async () => "Killed",
    outageBaseMs: 50,
  });
  await runNight({
    config: projectConfig(dir),
    handlers: {
      "mutate-unit": async (item, { queue }) => void enqueueKillMutant(queue, unit, mutant, item.priority),
      "kill-mutant": job,
    },
    prepare: async () => {},
  });

  const nightDir = path.join(dir, "runs", listNights(path.join(dir, "runs"))[0]!);
  const [item] = allJobs(nightDir).list({ kind: "kill-mutant" });
  assert.equal(item!.state, "done");
  assert.equal(item!.attempts, 0);
  assert.equal(writer.calls, 4);
  const log = readFileSync(path.join(nightDir, "night-shift.log"), "utf8");
  assert.equal(log.match(/triage-model unavailable, retrying in 1 s/g)?.length, 1);
  assert.equal(log.match(/writer-model unavailable, retrying in 1 s/g)?.length, 1);
  assert.doesNotMatch(log, /failed/);
});

test("a tirion run that meets an outage is deferred", async (t) => {
  const { context, attempt, count } = await setup(t);
  const script = path.join(import.meta.dirname, "fixtures", "fake-tirion.cjs");
  const standIn = (mode: string) => ({ command: process.execPath, commandArgs: [script, mode] });
  const request = { task: "t", targetDir: context.targetDir, graveyardFile, testCommand: "node {tests}" };
  for (const mode of ["overloaded", "cut-off", "offline", "lost"]) {
    await assert.rejects(tirionWriter(request, context.config, standIn(mode)), OutageError, mode);
  }

  context.config.writer = "tirion";
  const options = { triageModel: triageModel(), tirion: standIn("overloaded") };
  const error = await attempt(options);
  assert.equal(delayOf(error), 30);
  assert.match(error!.message, /^tirion unavailable, retrying in 30 s$/);
  assert.equal(delayOf(await attempt(options)), 60);
  assert.equal(await attempt({ ...options, tirion: standIn("ok") }), undefined);
  assert.equal(count(), 0);
});
