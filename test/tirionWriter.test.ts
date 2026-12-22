import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { RateLimitError } from "../src/agents/rateLimit.ts";
import { findTirion, tirionEnv, tirionWriter, type TirionOptions } from "../src/agents/tirionWriter.ts";
import { killMutantJob } from "../src/jobs/killMutant.ts";
import { createNightLog } from "../src/log.ts";
import type { NightContext } from "../src/night.ts";
import { enqueueKillMutant, openQueue } from "../src/queue.ts";
import { graveyardFile, makeTarget, mutant, triageModel, unit } from "./fixtures/kill-project.ts";
import { projectConfig } from "./fixtures/night-project.ts";

const script = path.join(import.meta.dirname, "fixtures", "fake-tirion.cjs");
const standIn = (mode: string): TirionOptions => ({ command: process.execPath, commandArgs: [script, mode] });
const sonar = { cloud: "eu" as const, organization: "org", projectKey: "org_repo", complexityThreshold: 25 };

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
  const env = { ...process.env, SONAR_TOKEN: "sonar-secret", GEMINI_API_KEY: "gemini-secret", TIRION_HOME: "tirion-home" };
  const sessions: string[] = [];
  const run = await tirionWriter(request, { env, sonar }, { ...standIn("ok"), onSession: (id) => sessions.push(id) });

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
  assert.equal(seen.env.TIRION_VORTEX_TOKEN, "sonar-secret");
  assert.equal(seen.env.TIRION_VORTEX_CLOUD, "eu");
  assert.equal(seen.env.TIRION_VORTEX_ORGANIZATION, "org");
  assert.equal(seen.env.TIRION_VORTEX_PROJECT, "org_repo");

  const listed = Object.keys(tirionEnv(env, sonar));
  // What Omega's sandbox and Node's spawn on Windows add by themselves: the OS basics, no secrets.
  const basics = [
    ...["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "HOMEDRIVE"],
    ...["HOMEPATH", "LOGONSERVER", "USERDOMAIN", "USERNAME", "USERPROFILE"],
  ];
  const extra = Object.keys(seen.env).filter((name) => !listed.includes(name) && !basics.includes(name.toUpperCase()));
  // The sandbox marks the processes it starts, so that it can end them.
  assert.deepEqual(extra.filter((name) => name !== "_OMEGA_SBX_REAP_ID"), []);
  assert.doesNotMatch(JSON.stringify(seen.env), /gemini-secret|leaked/);
});

test("no Vortex variables without Sonar or a token", () => {
  assert.deepEqual(tirionEnv({ PATH: "p", SONAR_TOKEN: "x" }), { PATH: "p" });
  assert.deepEqual(tirionEnv({ PATH: "p" }, sonar), { PATH: "p" });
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
  const context: NightContext = {
    config,
    night: "2026-12-23",
    nightDir,
    targetDir,
    queue,
    log: createNightLog(nightDir),
    spend: () => {},
    budgetUsd: 5,
  };
  enqueueKillMutant(queue, unit, mutant, "normal");
  const job = killMutantJob({ triageModel: triageModel(), tirion: standIn("ok"), runMutant: async () => "Killed" });
  const result = await job(queue.list()[0]!, context);

  assert.equal(result?.verdict, "killed");
  assert.ok(existsSync(path.join(targetDir, graveyardFile)));
  assert.match(readFileSync(path.join(nightDir, "night-shift.log"), "utf8"), /tirion session sess-1 for math/);
});
