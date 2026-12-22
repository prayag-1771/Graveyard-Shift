// Tracing to a file and to Future AGI. SPEC.md section 12. Only a local server is contacted.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { agent, OmegaRuntime, ProviderRegistry, type TraceSink } from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { validateConfig } from "../src/config.ts";
import { killMutantJob } from "../src/jobs/killMutant.ts";
import { createNightLog } from "../src/log.ts";
import { listNights, runNight, type NightContext } from "../src/night.ts";
import { enqueueKillMutant, openQueue } from "../src/queue.ts";
import { runCommand } from "../src/tools/exec.ts";
import { mutantKey } from "../src/tools/stryker.ts";
import { createTracing } from "../src/tracing.ts";
import { makeTarget, mutant, triageModel, unit, writerModel } from "./fixtures/kill-project.ts";
import { makeProject, projectConfig } from "./fixtures/night-project.ts";

const PROMPT = "a-prompt-that-must-stay-local";
const KEYS = { FI_API_KEY: "fake-api-key", FI_SECRET_KEY: "fake-secret-key" };

function tempNight(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "graveyard-trace-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const nightDir = path.join(dir, "2026-12-23");
  const log = createNightLog(nightDir);
  const read = (file: string) => readFileSync(path.join(nightDir, file), "utf8");
  return { nightDir, log, read };
}

async function runAgent(trace: TraceSink): Promise<void> {
  const model = scriptedModel({ id: "test-model", turns: [{ content: "ok", usage: { inputTokens: 3, outputTokens: 1 } }] });
  const providers = new ProviderRegistry();
  providers.register(model);
  const runtime = new OmegaRuntime({ providers, trace, autoTracing: false });
  const spec = agent({ id: "a", name: "A", instructions: "x", model: model.id }).spec;
  await runtime.run(spec, { input: PROMPT, sessionId: "2026-12-23:mutant:x" });
}

/** A local stand-in for Future AGI. One that does not answer leaves every request open. */
async function server(t: TestContext, answers = true) {
  const requests: { url: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const http = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      requests.push({ url: request.url!, headers: request.headers, body });
      if (answers) response.end("{}");
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => {
    http.closeAllConnections();
    http.close();
  });
  return { requests, url: `http://127.0.0.1:${(http.address() as AddressInfo).port}` };
}

test("the file sink receives an agent run's events, with no secret in them", async (t) => {
  const { nightDir, log, read } = tempNight(t);
  const tracing = createTracing(nightDir, { env: { SOME_TOKEN: "test-model" } }, log);
  await runAgent(tracing.sink);
  await tracing.close();
  const events = JSON.parse(read("trace.json")) as { kind: string }[];
  assert.ok(events.some((event) => event.kind === "run.started"));
  assert.ok(events.some((event) => event.kind === "run.finished"));
  assert.doesNotMatch(read("trace.json"), /test-model/);
  assert.match(read("night-shift.log"), /tracing to runs\/2026-12-23\/trace\.json only \(no Future AGI keys\)/);
});

test("with keys the spans are POSTed with them, without the prompts", async (t) => {
  const { nightDir, log, read } = tempNight(t);
  const { requests, url } = await server(t);
  const tracing = createTracing(nightDir, { env: { ...KEYS, FI_BASE_URL: url } }, log);
  await runAgent(tracing.sink);
  await tracing.close();

  assert.ok(requests.length > 0);
  for (const request of requests) {
    assert.equal(request.url, "/tracer/v1/traces");
    assert.equal(request.headers["x-api-key"], KEYS.FI_API_KEY);
    assert.equal(request.headers["x-secret-key"], KEYS.FI_SECRET_KEY);
  }
  const sent = requests.map((request) => request.body).join("");
  assert.match(sent, /project_name.{0,40}graveyard-shift/);
  assert.doesNotMatch(sent, new RegExp(PROMPT));
  assert.match(read("night-shift.log"), /tracing to Future AGI as project graveyard-shift/);
  assert.doesNotMatch(read("night-shift.log") + read("trace.json"), /fake-(api|secret)-key/);
  assert.doesNotMatch(read("night-shift.log"), /could not send|giving up/);
});

test("captureContent and FI_PROJECT_NAME are honoured", async (t) => {
  const { nightDir, log } = tempNight(t);
  const { requests, url } = await server(t);
  const env = { ...KEYS, FI_BASE_URL: url, FI_PROJECT_NAME: "trial-project" };
  const tracing = createTracing(nightDir, { env, tracing: { captureContent: true } }, log);
  await runAgent(tracing.sink);
  await tracing.close();
  const sent = requests.map((request) => request.body).join("");
  assert.match(sent, /trial-project/);
  assert.match(sent, new RegExp(PROMPT));
});

test("without both keys no request is made", async (t) => {
  const { nightDir, log } = tempNight(t);
  const { requests, url } = await server(t);
  const tracing = createTracing(nightDir, { env: { FI_API_KEY: KEYS.FI_API_KEY, FI_BASE_URL: url } }, log);
  await runAgent(tracing.sink);
  await tracing.close();
  assert.equal(requests.length, 0);
});

test("a flush that hangs is cut off at the limit and logged", async (t) => {
  const { nightDir, log, read } = tempNight(t);
  const { url } = await server(t, false);
  const tracing = createTracing(nightDir, { env: { ...KEYS, FI_BASE_URL: url } }, log, { flushLimitMs: 300 });
  await runAgent(tracing.sink);
  const started = performance.now();
  await tracing.close();
  assert.ok(performance.now() - started < 3000);
  assert.match(read("night-shift.log"), /sending traces to Future AGI took more than 0\.3 s: giving up/);
});

test("a child of a traced night sees neither Future AGI key", async (t) => {
  const { nightDir, log } = tempNight(t);
  const before = { ...process.env };
  t.after(() => {
    for (const name of Object.keys(KEYS)) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  });
  for (const name of Object.keys(KEYS)) delete process.env[name];
  const tracing = createTracing(nightDir, { env: { ...KEYS } }, log);
  t.after(() => tracing.close());
  assert.equal(process.env.FI_API_KEY, undefined);
  assert.equal(process.env.FI_SECRET_KEY, undefined);

  const print = "console.log(JSON.stringify(Object.keys(process.env).filter((n) => /^FI_(API|SECRET)_KEY$/i.test(n))))";
  const seen = async (env?: Record<string, string>) =>
    (await runCommand("node", ["-e", print], { cwd: nightDir, timeoutMs: 30_000, env })).stdout.trim();
  assert.equal(await seen(), "[]");
  // Nor when they came from the night's own environment, or are passed along.
  Object.assign(process.env, KEYS);
  assert.equal(await seen(), "[]");
  assert.equal(await seen(KEYS), "[]");
});

test("every runtime of a mutant records to the night's trace under one session", async (t) => {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const nightDir = path.join(dir, "runs", "2026-12-23");
  const log = createNightLog(nightDir);
  const tracing = createTracing(nightDir, { env: {} }, log);
  const queue = openQueue(nightDir);
  enqueueKillMutant(queue, unit, mutant, "normal");
  const config = projectConfig(dir);
  config.writer = "omega";
  const context: NightContext = {
    config,
    night: "2026-12-23",
    nightDir,
    targetDir: path.join(dir, "work", "target"),
    queue,
    log,
    spend: () => {},
    budgetUsd: 5,
    trace: tracing.sink,
  };
  const job = killMutantJob({ triageModel: triageModel(), writerModel: writerModel(), runMutant: async () => "Killed" });
  await job(queue.list()[0]!, context);
  await tracing.close();

  const text = readFileSync(path.join(nightDir, "trace.json"), "utf8");
  const events = JSON.parse(text) as { kind: string; data: { agentId?: string; sessionId?: string } }[];
  const started = events.filter((event) => event.kind === "run.started");
  assert.deepEqual(started.map((event) => event.data.agentId).sort(), ["triage", "writer"]);
  const session = `2026-12-23:${mutantKey(mutant)}`;
  for (const event of started) assert.equal(event.data.sessionId, session);
  assert.ok(events.some((event) => event.kind.startsWith("workflow.")));
});

test("a night says once where its traces go", async (t) => {
  const dir = makeProject(["a"]);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  await runNight({ config: projectConfig(dir), handlers: {}, prepare: async () => {} });
  const night = listNights(path.join(dir, "runs"))[0]!;
  const log = readFileSync(path.join(dir, "runs", night, "night-shift.log"), "utf8");
  assert.equal(log.match(/tracing to /g)?.length, 1);
});

test("tracing.captureContent is an optional boolean", () => {
  const raw = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "graveyard.config.json"), "utf8"));
  assert.deepEqual(validateConfig({ ...raw, tracing: {} }).tracing, { captureContent: false });
  assert.deepEqual(validateConfig({ ...raw, tracing: { captureContent: true } }).tracing, { captureContent: true });
  assert.throws(() => validateConfig({ ...raw, tracing: { captureContent: "yes" } }), /tracing\.captureContent/);
  assert.throws(() => validateConfig({ ...raw, tracing: true }), /tracing: expected an object/);
});
