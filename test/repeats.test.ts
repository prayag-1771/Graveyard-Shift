// Repeats stay out of night-shift.log. SPEC.md section 12. No network and no real model.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { functionModel, type ScriptedModel } from "@future-agi/omega-core/testing";
import { killMutantJob, type KillMutantOptions } from "../src/jobs/killMutant.ts";
import { createNightLog, formatTime } from "../src/log.ts";
import { runNight, type NightContext } from "../src/night.ts";
import { enqueueKillMutant, openQueue } from "../src/queue.ts";
import { goodTest, makeTarget, mutant, triageReply, unit } from "./fixtures/kill-project.ts";
import { allJobs, projectConfig } from "./fixtures/night-project.ts";

async function setup(t: TestContext) {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const nightDir = path.join(dir, "runs", "2026-12-23");
  mkdirSync(nightDir, { recursive: true });
  const config = projectConfig(dir);
  const log = () => readFileSync(path.join(nightDir, "night-shift.log"), "utf8");
  const events = () =>
    readFileSync(path.join(nightDir, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { message: string; detail?: Record<string, unknown> });
  return { dir, nightDir, config, log, events };
}

/** A night's context for running the job without a night around it. */
function direct({ dir, nightDir, config }: Awaited<ReturnType<typeof setup>>) {
  const queue = openQueue(nightDir);
  enqueueKillMutant(queue, unit, mutant, "normal");
  enqueueKillMutant(queue, unit, { ...mutant, replacement: "a * b" }, "normal");
  const context: NightContext = {
    config,
    night: "2026-12-23",
    nightDir,
    targetDir: path.join(dir, "work", "target"),
    queue,
    log: createNightLog(nightDir),
    spend: () => {},
    budgetUsd: 5,
  };
  return { context, items: queue.list() };
}

const triage = () => functionModel({ id: "triage-model", respond: () => triageReply("killable") });

/** Writes the test each time it is asked anew; fails with `errors` first. */
function writer(id: string, ...errors: string[]): ScriptedModel {
  return functionModel({
    id,
    respond: (request) => {
      const error = errors.shift();
      if (error) throw new Error(error);
      if (request.messages.some((message) => message.role === "tool")) return "done";
      return { content: "", toolCalls: [{ id: "w", name: "add_graveyard_test", arguments: { code: goodTest } }] };
    },
  }) as ScriptedModel;
}

const count = (text: string, pattern: RegExp) => text.match(new RegExp(pattern, "g"))?.length ?? 0;

test("with every writer used up, one line says so and no job is leased until the reset", async (t) => {
  const { nightDir, config, log, events } = await setup(t);
  // The clock stands still until the jobs are queued, so that a slow start cannot pass the reset.
  const start = Date.now();
  let queuedAt: number | undefined;
  const now = () => (queuedAt === undefined ? start : start + Date.now() - queuedAt);
  const reset = start + 5000;
  writeFileSync(path.join(nightDir, "quota.json"), JSON.stringify({ "google:gemini-3.5-flash": reset }));
  const leased: number[] = [];
  const { writerFreeAt } = killMutantJob();
  await runNight({
    config,
    night: "2026-12-23",
    now,
    handlers: {
      "mutate-unit": async (item, { queue }) => {
        for (let i = 0; i < 50; i++) enqueueKillMutant(queue, unit, { ...mutant, replacement: `${i}` }, item.priority);
        queuedAt = Date.now();
      },
      "kill-mutant": Object.assign(async () => void leased.push(now()), { writerFreeAt }),
    },
    prepare: async () => {},
  });

  assert.equal(leased.length, 50);
  assert.ok(Math.min(...leased) >= reset);
  assert.equal(allJobs(nightDir).list({ kind: "kill-mutant" }).filter((item) => item.state === "done").length, 50);
  assert.equal(count(log(), /no writer free until /), 1);
  assert.ok(log().includes(`no writer free until ${formatTime(new Date(reset))}; 50 job(s) wait`));
  assert.doesNotMatch(log(), /waiting until/);
  const line = events().find((event) => event.message.startsWith("no writer free"));
  assert.deepEqual(line?.detail, { until: reset, jobs: 50 });
});

test("a used-up writer's skip is logged once, not once per job, until it was free again", async (t) => {
  const project = await setup(t);
  const { nightDir, config, log, events } = project;
  config.ladder = ["omega:writer", "omega:writerStrong"];
  config.models = { triage: "test:t", writer: "test:a", writerStrong: "test:s" };
  const start = Date.now();
  let clock = start;
  writeFileSync(path.join(nightDir, "quota.json"), JSON.stringify({ "test:a": clock + 3_600_000 }));
  const { context, items } = direct(project);
  context.now = () => clock;
  const strong = writer("test:s");
  // Once free again, test:a runs out for the day a second time.
  const first = writer("test:a");
  let spent = false;
  const again = functionModel({
    id: "test:a",
    respond: () => {
      spent = true;
      throw new Error('429 RESOURCE_EXHAUSTED {"retryDelay": "7200s"}');
    },
  });
  const job = killMutantJob({
    runMutant: async () => "Survived",
    createModel: (name) => (name === "test:t" ? triage() : name === "test:s" ? strong : clock > start ? again : first),
  });
  for (const item of items) await assert.rejects(job(item, context), /Survived/);

  const skip = /skipping writer omega:writer for .*: no model free/;
  assert.equal(count(log(), skip), 1);
  assert.equal(events().filter((event) => skip.test(event.message)).length, 2);

  clock += 2 * 3_600_000;
  await assert.rejects(job(items[0]!, context), /Survived/);
  assert.ok(spent);
  assert.equal(count(log(), skip), 1);
  await assert.rejects(job(items[1]!, context), /Survived/);
  assert.equal(count(log(), skip), 2);
});

test("picked up again is logged after a restart, not after a deferral", async (t) => {
  const project = await setup(t);
  const { log, events } = project;
  const { context, items } = direct(project);
  const busy = "503 UNAVAILABLE";
  const options: KillMutantOptions = {
    runMutant: async () => "Survived",
    triageModel: triage(),
    writerModel: writer("writer-model", busy, busy),
  };
  const job = killMutantJob(options);
  const again = /picked up again from step \d of 9 \(write\)/;
  const noted = () => events().filter((event) => again.test(event.message)).length;

  await assert.rejects(job(items[0]!, context), /unavailable/i);
  await assert.rejects(job(items[0]!, context), /unavailable/i);
  assert.equal(count(log(), again), 0);
  assert.equal(noted(), 1);

  // A new handler is a new process.
  await assert.rejects(killMutantJob(options)(items[0]!, context), /Survived/);
  assert.equal(count(log(), again), 1);
  assert.equal(noted(), 2);
});
