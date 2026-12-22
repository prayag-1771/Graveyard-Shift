import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { RateLimitError } from "../src/agents/rateLimit.ts";
import { readWriterRecord } from "../src/agents/ladder.ts";
import { findTirion, tirionCost, tirionEnv, tirionWriter, type TirionOptions } from "../src/agents/tirionWriter.ts";
import { killMutantJob } from "../src/jobs/killMutant.ts";
import { createNightLog } from "../src/log.ts";
import type { NightContext } from "../src/night.ts";
import { enqueueKillMutant, openQueue } from "../src/queue.ts";
import { mutantKey } from "../src/tools/stryker.ts";
import { graveyardFile, makeTarget, mutant, triageModel, unit } from "./fixtures/kill-project.ts";
import { projectConfig } from "./fixtures/night-project.ts";

const script = path.join(import.meta.dirname, "fixtures", "fake-tirion.cjs");
const standIn = (mode: string): TirionOptions => ({ command: process.execPath, commandArgs: [script, mode] });
const vortex = {
  TIRION_VORTEX_TOKEN: "vortex-token",
  TIRION_VORTEX_CLOUD: "eu",
  TIRION_VORTEX_ORGANIZATION: "org",
  TIRION_VORTEX_PROJECT: "org_repo",
};

async function setup(t: TestContext) {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const targetDir = path.join(dir, "work", "target");
  const request = { task: "kill the mutant\nrm -rf is only text here", targetDir, graveyardFile, testCommand: "node {tests}" };
  const saw = () => JSON.parse(readFileSync(path.join(dir, "work", "tirion-saw.json"), "utf8"));
  return { dir, targetDir, request, saw };
}

test("tirion gets the spec's arguments, the task on stdin and only the listed variables", async (t) => {
  const { targetDir, request, saw } = await setup(t);
  // A variable of this process that must not be inherited.
  process.env.GRAVEYARD_CANARY = "leaked";
  t.after(() => delete process.env.GRAVEYARD_CANARY);
  const env = { ...process.env, ...vortex, SONAR_TOKEN: "sonar-secret", GEMINI_API_KEY: "gemini-secret", TIRION_HOME: "tirion-home" };
  const sessions: string[] = [];
  const run = await tirionWriter(request, { env }, { ...standIn("ok"), onSession: (id) => sessions.push(id) });

  assert.deepEqual(run, { sessionId: "sess-1", status: "completed", finalText: "done", usage: { turn: {} } });
  assert.deepEqual(sessions, ["sess-1"]);
  const seen = saw();
  assert.equal(
    seen.args.join(" "),
    `--cd ${targetDir} --prompt - --mode build --access workspace --prompt-permission-mode auto-approve-ask ` +
      "--format result-json --timeout 540 --max-model-requests 25",
  );
  assert.equal(seen.task, request.task);
  assert.equal(seen.env.TIRION_HOME, "tirion-home");
  for (const [name, value] of Object.entries(vortex)) assert.equal(seen.env[name], value);

  const listed = Object.keys(tirionEnv(env));
  // What Omega's sandbox and Node's spawn on Windows add by themselves: the OS basics, no secrets.
  const basics = [
    ...["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "HOMEDRIVE"],
    ...["HOMEPATH", "LOGONSERVER", "USERDOMAIN", "USERNAME", "USERPROFILE"],
  ];
  const extra = Object.keys(seen.env).filter((name) => !listed.includes(name) && !basics.includes(name.toUpperCase()));
  // The sandbox marks the processes it starts, so that it can end them.
  const added = ["_OMEGA_SBX_REAP_ID"];
  // Under coverage (npm run test:coverage) Node itself gives every child process NODE_V8_COVERAGE,
  // whatever environment it is spawned with, so it is not a leak in our allowlist.
  if (process.env.NODE_V8_COVERAGE !== undefined) added.push("NODE_V8_COVERAGE");
  assert.deepEqual(extra.filter((name) => !added.includes(name)), []);
  assert.doesNotMatch(JSON.stringify(seen.env), /sonar-secret|gemini-secret|leaked/);
});

test("a run's cost is read from its usage, and missing fields are 0", async (t) => {
  const none = { estimatedUsd: 0, coveredUsd: 0 };
  for (const usage of [undefined, null, {}, { turn: null }, { turn: { estimated_usd_micros: null } }, "x"]) {
    assert.deepEqual(tirionCost(usage), none);
  }
  assert.deepEqual(tirionCost({ turn: { estimated_usd_micros: 1_500_000 } }), { estimatedUsd: 1.5, coveredUsd: 0 });

  const { request } = await setup(t);
  const config = { env: { ...process.env } };
  const costs: unknown[] = [];
  const onCost = (cost: unknown) => costs.push(cost);
  await tirionWriter(request, config, { ...standIn("costly"), onCost });
  await assert.rejects(tirionWriter(request, config, { ...standIn("crash"), onCost }), /something broke/);
  assert.deepEqual(costs, [{ estimatedUsd: 0.25, coveredUsd: 0.2 }, none]);
});

test("Vortex variables are passed only when set", () => {
  assert.deepEqual(tirionEnv({ PATH: "p", SONAR_TOKEN: "x", TIRION_VORTEX_TOKEN: "" }), { PATH: "p" });
  assert.deepEqual(tirionEnv({ PATH: "p", TIRION_VORTEX_PROJECT: "k" }), { PATH: "p", TIRION_VORTEX_PROJECT: "k" });
});

const configured = { providerProfile: "config-profile", baseModel: "config-model" };
const fromEnv = { TIRION_BUILD_PROVIDER_PROFILE: "env-profile", TIRION_BUILD_BASE_MODEL: "env-model" };
const fromConfig = { TIRION_BUILD_PROVIDER_PROFILE: "config-profile", TIRION_BUILD_BASE_MODEL: "config-model" };

test("the model choice comes from the config, the environment, or neither; the environment wins", () => {
  assert.deepEqual(tirionEnv({}, configured), fromConfig);
  assert.deepEqual(tirionEnv(fromEnv), fromEnv);
  assert.deepEqual(tirionEnv(fromEnv, configured), fromEnv);
  assert.deepEqual(tirionEnv({}), {});
  assert.deepEqual(tirionEnv({}, {}), {});
  // Each value is chosen on its own, and an empty variable is not set.
  const mixed = { TIRION_BUILD_PROVIDER_PROFILE: "", TIRION_BUILD_BASE_MODEL: "env-model" };
  assert.deepEqual(tirionEnv(mixed, configured), { ...fromConfig, TIRION_BUILD_BASE_MODEL: "env-model" });
  assert.deepEqual(tirionEnv({ TIRION_REASONING_EFFORT: "low" }), { TIRION_REASONING_EFFORT: "low" });
});

test("the configured model reaches a tirion started without it in the environment", async (t) => {
  const { request, saw } = await setup(t);
  // This machine may have its own choice set.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^TIRION_/i.test(name)));
  await tirionWriter(request, { env, tirion: configured }, standIn("ok"));
  const seen = saw().env;
  for (const [name, value] of Object.entries(fromConfig)) assert.equal(seen[name], value);
  assert.equal(seen.TIRION_REASONING_EFFORT, undefined);
});

test("an incomplete run goes on to verify; a crash, a timeout and a rate limit do not", async (t) => {
  const { request } = await setup(t);
  const config = { env: { ...process.env } };
  assert.equal((await tirionWriter(request, config, standIn("incomplete"))).status, "incomplete");
  await assert.rejects(tirionWriter(request, config, standIn("crash")), /exit 1, no result\): something broke/);
  await assert.rejects(tirionWriter(request, config, { ...standIn("hang"), timeoutMs: 2000 }), /timed out after 2 s/);
  await assert.rejects(tirionWriter(request, config, standIn("limited")), (error: Error) => {
    assert.ok(error instanceof RateLimitError);
    assert.equal(error.retryInMs, 7000);
    return true;
  });
});

test("tirion is found on PATH, then under LOCALAPPDATA on Windows", async (t) => {
  const { dir } = await setup(t);
  const name = process.platform === "win32" ? "tirion.exe" : "tirion";
  const onPath = path.join(dir, "bin");
  const installed = path.join(dir, "Programs", "tirion");
  for (const folder of [onPath, installed]) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, name), "");
  }
  const env = { PATH: ["relative", onPath].join(path.delimiter), LOCALAPPDATA: dir };
  assert.equal(findTirion(env), path.join(onPath, name));
  assert.equal(findTirion({ LOCALAPPDATA: dir }), process.platform === "win32" ? path.join(installed, name) : undefined);
  assert.equal(findTirion({}), undefined);
});

test("the kill-mutant job uses the tirion writer and logs its session", async (t) => {
  const { dir, targetDir } = await setup(t);
  const nightDir = path.join(dir, "runs", "2026-12-23");
  const queue = openQueue(nightDir);
  const config = projectConfig(dir);
  config.writer = "tirion";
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
  };
  enqueueKillMutant(queue, unit, mutant, "normal");
  const job = killMutantJob({ triageModel: triageModel(), tirion: standIn("costly"), runMutant: async () => "Killed" });
  const result = await job(queue.list()[0]!, context);

  assert.equal(result?.verdict, "killed");
  // The whole estimate is the attempt's cost; only the uncovered part counts against the budget.
  assert.equal(result?.costUsd, 0.25);
  assert.equal(readWriterRecord(nightDir, mutantKey(mutant)).coveredUsd, 0.2);
  assert.deepEqual(spent.map((usd) => usd.toFixed(2)), ["0.05"]);
  assert.ok(existsSync(path.join(targetDir, graveyardFile)));
  assert.match(readFileSync(path.join(nightDir, "night-shift.log"), "utf8"), /tirion session sess-1 for math/);
});
