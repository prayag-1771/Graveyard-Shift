import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createProviderFromModel } from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { rateLimitDelayMs } from "../src/agents/rateLimit.ts";
import { killMutantJob } from "../src/jobs/killMutant.ts";
import { listNights, runNight } from "../src/night.ts";
import { enqueueKillMutant, openQueue } from "../src/queue.ts";
import { goodTest, makeTarget, mutant, triageReply, unit } from "./fixtures/kill-project.ts";
import { projectConfig } from "./fixtures/night-project.ts";
import { allJobs } from "./fixtures/night-project.ts";

const limit = () => new Error('429 RESOURCE_EXHAUSTED {"retryDelay": "0.2s"}');

test("a rate limit defers the job without using an attempt, and is logged once a minute per model", async (t) => {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const triage = scriptedModel({ id: "triage-model", turns: [limit(), triageReply("killable")] });
  const write = { content: "", toolCalls: [{ id: "w", name: "add_graveyard_test", arguments: { code: goodTest } }] };
  const writer = scriptedModel({ id: "writer-model", turns: [limit(), limit(), write, "done"] });
  const job = killMutantJob({ triageModel: triage, writerModel: writer, runMutant: async () => "Killed" });
  const nightDirs = () => path.join(dir, "runs", listNights(path.join(dir, "runs"))[0]!);

  await runNight({
    config: projectConfig(dir),
    handlers: {
      // Stands in for the mutate-unit job, so that the night itself creates the queue's job.
      "mutate-unit": async (item, { queue }) => void enqueueKillMutant(queue, unit, mutant, item.priority),
      "kill-mutant": job,
    },
    prepare: async () => {},
  });

  const [item] = allJobs(nightDirs()).list({ kind: "kill-mutant" });
  assert.equal(item!.state, "done");
  assert.equal(item!.attempts, 0);
  // With no other model for triage it is skipped, not waited for, and not asked again.
  assert.equal(triage.calls, 1);
  assert.equal(writer.calls, 4);
  const log = readFileSync(path.join(nightDirs(), "night-shift.log"), "utf8");
  assert.match(log, /triage skipped for math ArithmeticOperator at L1:33: no model free/);
  assert.equal(log.match(/writer-model rate-limited, retrying in 1 s/g)?.length, 1);
  assert.doesNotMatch(log, /failed/);
});

test("the delay is the provider's, 60 s by default and at most 15 minutes", () => {
  assert.equal(rateLimitDelayMs(limit()), 200);
  assert.equal(rateLimitDelayMs(new Error("RESOURCE_EXHAUSTED")), 60_000);
  assert.equal(rateLimitDelayMs(new Error('RESOURCE_EXHAUSTED "retryDelay":"86400s"')), 900_000);
  assert.equal(rateLimitDelayMs(Object.assign(new Error("slow down"), { status: 429 })), 60_000);
  assert.equal(rateLimitDelayMs(Object.assign(new Error("slow down"), { status: 429, retryAfterMs: 5000 })), 5000);
  assert.equal(rateLimitDelayMs(new Error("wrapped", { cause: limit() })), 200);
  assert.equal(rateLimitDelayMs(new Error("503 unavailable")), undefined);
  assert.equal(rateLimitDelayMs("429"), undefined);
});

test("a real provider's 429 answer is recognised with its retryDelay", async () => {
  const body = [{ error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ retryDelay: "34s" }] } }];
  const model = createProviderFromModel("google:gemini-3.8-flash", {
    env: { GEMINI_API_KEY: "test-key" },
    retry: false,
    fetch: async () => new Response(JSON.stringify(body), { status: 429 }),
  });
  await assert.rejects(model.generate({ model: model.id, messages: [] } as never), (error) => {
    assert.equal(rateLimitDelayMs(error), 34_000);
    return true;
  });
});
