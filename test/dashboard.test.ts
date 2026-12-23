// The dashboard. SPEC.md section 20. No night is run; only 127.0.0.1 is used.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { run } from "../src/cli.ts";
import { PAGE } from "../src/dashboard/page.ts";
import { startDashboard } from "../src/dashboard/server.ts";
import { summarize } from "../src/dashboard/summary.ts";
import { createNightLog } from "../src/log.ts";
import { runNight } from "../src/night.ts";
import { makeProject, projectConfig } from "./fixtures/night-project.ts";

const at = (clock: string) => `2026-12-23T${clock}.000Z`;
const line = (clock: string, agent: string, message: string, detail?: object) =>
  JSON.stringify({ time: at(clock), agent, message, detail });
const note = (clock: string, detail: object, message = "note") =>
  JSON.stringify({ time: at(clock), agent: "system", message, detail, note: true });

const job = (clock: string, state: string, label: string, worker?: number) =>
  note(clock, { event: "job", state, label, worker });

const FIXTURE = [
  line("00:00:00", "system", "tracing to runs/2026-12-23/trace.json only (no Future AGI keys)"),
  note("00:00:01", { event: "start", workers: 2, budgetUsd: 7 }),
  job("00:02:00", "started", "mutate-unit duration"),
  line("00:10:00", "mutator", "duration: 308 mutants, 40 survived (score 87.0%)"),
  job("00:10:01", "ended", "mutate-unit duration"),
  job("00:11:00", "started", "duration Regex at L12", 0),
  line("00:12:00", "hunter", "witness for duration Regex at L12: d('P1')", { key: "a" }),
  line("00:13:00", "hunter", "review of duration Regex at L12: approve", { review: { notes: "fine" } }),
  line("00:14:00", "hunter", "killed duration Regex at L12 (test passes 3/3)", { key: "a" }),
  line("00:15:00", "system", "google:x used up its daily quota until 13:30; writer now uses google:y"),
  note("00:16:00", { event: "deferral", error: "OutageError" }, "google:y unavailable, retrying in 30 s"),
  line("00:16:00", "system", "google:y unavailable, retrying in 30 s"),
  note("00:17:00", { event: "deferral", error: "RateLimitError" }, "google:y rate-limited, retrying in 60 s"),
  note("00:18:00", { event: "deferral", error: "RateLimitError" }, "google:y rate-limited, retrying in 60 s"),
  line("00:20:00", "system", "restart: 1 done, 39 queued, 1 leased (stale, held by pid 5)"),
  note("00:20:01", { event: "start", workers: 2, budgetUsd: 7 }),
  line("00:21:00", "system", "picked up again from step 4 of 8 (triage) for duration Regex at L20"),
  line("00:30:00", "triage", "equivalent duration Regex at L20: same", { key: "b" }),
  line("00:31:00", "hunter", "failed duration Regex at L30 (gave up, needs you): boom", { key: "c" }),
  line("00:32:00", "hunter", "review skipped for duration Regex at L13: no reviewer free"),
  line("00:40:00", "hunter", "killed duration Regex at L13 (test passes 3/3)", { key: "d" }),
  // Entered twice, as after a kill between the log and the queue: it counts once.
  line("00:40:01", "hunter", "killed duration Regex at L13 (test passes 3/3)", { key: "d" }),
  line("00:41:00", "mutator", "duration: score 87.0% -> 88.0% with the graveyard tests"),
  note("00:41:01", { event: "spend", usd: 0.25, totalUsd: 1.25 }),
  note("00:41:02", { event: "counts", counts: { "mutate-unit": { done: 1 }, "kill-mutant": { done: 3, queued: 36, dead: 1 } } }),
  job("00:42:00", "started", "duration Regex at L40", 1),
  note("00:43:00", { event: "step", worker: 1, label: "duration Regex at L40", step: 6, of: 8, name: "verify" }),
  '{"time":"2026-12-23T00:44:00.000Z","agent":"hunter","mess',
].join("\n");

function project(t: TestContext) {
  const dir = makeProject(["duration"]);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const config = { ...projectConfig(dir), budgetUsd: 5 };
  const nightDir = path.join(dir, "runs", "2026-12-23");
  mkdirSync(nightDir, { recursive: true });
  const events = path.join(nightDir, "events.jsonl");
  return { dir, config, nightDir, events };
}

const statfs = async () => ({ bavail: 2048, bsize: 1024 * 1024 });

async function serve(t: TestContext, options: Parameters<typeof startDashboard>[0]) {
  const dashboard = await startDashboard({ port: 0, statfs, pollMs: 20, ...options });
  t.after(() => dashboard.close());
  return dashboard;
}

test("/summary gives every number of the night", async (t) => {
  const { config, events } = project(t);
  writeFileSync(events, FIXTURE);
  const now = Date.parse(at("01:00:00"));
  const dashboard = await serve(t, { config, now: () => now });
  const summary = await (await fetch(`${dashboard.url}summary`)).json();

  const { log, disk, ...rest } = summary;
  assert.deepEqual(rest, {
    night: "2026-12-23",
    status: "running",
    startedAt: at("00:00:00"),
    lastEventAt: at("00:43:00"),
    elapsedMs: 3_600_000,
    kills: 2,
    spentUsd: 1.25,
    budgetUsd: 7,
    counts: { "mutate-unit": { done: 1 }, "kill-mutant": { done: 3, queued: 36, dead: 1 } },
    countsDerived: false,
    workers: [
      { name: "supervisor" },
      { name: "w0" },
      { name: "w1", job: "duration Regex at L40", step: 6, of: 8, stepName: "verify", since: at("00:43:00") },
    ],
    killsOverTime: [
      { time: at("00:14:00"), total: 1, label: "duration Regex at L12" },
      { time: at("00:40:00"), total: 2, label: "duration Regex at L13" },
    ],
    units: [{ name: "duration", survivors: 40, killed: 2, equivalent: 1, dead: 1, before: 87, after: 88 }],
    restarts: [{ time: at("00:20:00"), resumed: ["step 4 of 8 (triage) for duration Regex at L20"] }],
    witnesses: [{ time: at("00:12:00"), label: "duration Regex at L12", case: "d('P1')" }],
    reviews: [
      { time: at("00:13:00"), label: "duration Regex at L12", verdict: "approve", detail: "fine" },
      { time: at("00:32:00"), label: "duration Regex at L13", verdict: "skipped", detail: "no reviewer free" },
    ],
    modelsUsedUp: [{ time: at("00:15:00"), model: "google:x", what: "daily quota", until: "13:30" }],
    deferrals: {
      outage: 1,
      rateLimit: 2,
      other: 0,
      recent: [
        { time: at("00:16:00"), message: "google:y unavailable, retrying in 30 s" },
        { time: at("00:17:00"), message: "google:y rate-limited, retrying in 60 s" },
        { time: at("00:18:00"), message: "google:y rate-limited, retrying in 60 s" },
      ],
    },
    minFreeMb: 2,
  });
  assert.deepEqual(
    disk.map((d: { folder: string; freeMb: number }) => [d.folder, d.freeMb]),
    [["runs", 2048], [config.target.dir, 2048]],
  );
  // The notes are not log lines.
  assert.equal(log.length, 15);
  assert.equal(log.at(-1).message, "duration: score 87.0% -> 88.0% with the graveyard tests");
});

test("a night without notes is read from its log, and a finished one stops the clock", () => {
  const old = [
    line("00:00:00", "system", "tracing to runs/x/trace.json only (no Future AGI keys)"),
    line("00:00:01", "system", "worker w0 idle"),
    line("00:00:02", "scout", "core: full scan (no earlier scan)"),
    line("00:00:03", "scout", "utc: full scan (no earlier scan)"),
    line("00:00:04", "scout", "old: retry (unchanged): re-enqueued 1 never attempted, 2 killed but not on the base branch, 3 dead"),
    line("00:05:00", "mutator", "core: 10 mutants, 4 survived (score 60.0%)"),
    line("00:06:00", "hunter", "killed core Regex at L1 (test passes 3/3)"),
    line("00:07:00", "system", "lease expired on core Regex at L2: no attempts left, needs you"),
    line("00:08:00", "mutator", "failed mutate-unit utc (gave up, needs you): boom"),
    line("00:09:00", "system", "google:y unavailable, retrying in 30 s"),
    line("00:10:00", "report", "morning report written"),
  ].join("\n");
  const summary = summarize(old, { now: Date.parse(at("09:00:00")), budgetUsd: 5, spentUsd: 0.5 });
  assert.equal(summary.status, "ended");
  assert.equal(summary.elapsedMs, 600_000);
  assert.equal(summary.spentUsd, 0.5);
  assert.equal(summary.countsDerived, true);
  assert.deepEqual(summary.counts, {
    "mutate-unit": { done: 1, dead: 1 },
    "kill-mutant": { done: 1, queued: 8, dead: 1 },
    "rescore-unit": {},
  });
  assert.deepEqual(summary.workers.map((w) => w.name), ["supervisor", "w0"]);
  assert.equal(summary.deferrals.outage, 1);
  assert.equal(summarize("", { now: 0, budgetUsd: 5 }).status, "empty");
  const many = Array.from({ length: 60 }, (_, i) => line("00:00:00", "system", `line ${i}`)).join("\n");
  const last = summarize(many, { now: 0, budgetUsd: 5 }).log;
  assert.deepEqual([last.length, last[0]!.message], [50, "line 10"]);
});

test("the summary of a real night's notes: queue counts, workers and the end", async (t) => {
  const { dir, config } = project(t);
  const day = path.join(dir, "runs", "named");
  await runNight({
    config: { ...config, workers: 2 },
    night: "named",
    handlers: { "mutate-unit": async (_item, { spend }) => spend(0.5) },
    prepare: async () => {},
    statfs,
  });
  const dashboard = await serve(t, { config, night: "named" });
  const summary = await (await fetch(`${dashboard.url}summary`)).json();
  assert.equal(summary.night, path.basename(day));
  assert.equal(summary.status, "ended");
  assert.equal(summary.spentUsd, 0.5);
  assert.deepEqual(summary.counts["mutate-unit"], { done: 1 });
  assert.equal(summary.countsDerived, false);
  assert.deepEqual(summary.workers, [{ name: "supervisor" }, { name: "w0" }, { name: "w1" }]);
});

/** Reads server-sent events until there are `count` of them. */
async function reader(url: string, headers: Record<string, string> = {}) {
  const response = await fetch(`${url}events`, { headers });
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const stream = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  return async (count: number) => {
    const found = () => [...text.matchAll(/^id: (\S+)\ndata: (.*)\n\n/gm)];
    while (found().length < count) {
      const { value, done } = await stream.read();
      assert.ok(!done);
      text += value;
    }
    return found().map((match) => ({ id: match[1]!, data: match[2]! }));
  };
}

test("/events sends the lines appended after the client connects", { timeout: 30_000 }, async (t) => {
  const { config, nightDir, events } = project(t);
  writeFileSync(events, `${line("00:00:00", "system", "before")}\n`);
  const dashboard = await serve(t, { config });
  const next = await reader(dashboard.url);

  const log = createNightLog(nightDir);
  log.log("system", "one");
  const half = line("00:00:02", "system", "two €");
  appendFileSync(events, half.slice(0, 20));
  const [first] = await next(1);
  assert.equal(JSON.parse(first!.data).message, "one");
  // A line is sent only once it is whole.
  appendFileSync(events, `${half.slice(20)}\n`);
  const all = await next(2);
  assert.equal(all.length, 2);
  assert.equal(all[1]!.data, half);

  // A client that reconnects gets what it missed.
  const again = await reader(dashboard.url, { "last-event-id": all[0]!.id });
  assert.equal((await again(1))[0]!.data, half);
});

test("/events waits for a night that has no file yet", { timeout: 30_000 }, async (t) => {
  const { config, events } = project(t);
  const dashboard = await serve(t, { config, night: "2026-12-23" });
  const next = await reader(dashboard.url);
  writeFileSync(events, `${line("00:00:00", "system", "first")}\n`);
  assert.equal(JSON.parse((await next(1))[0]!.data).message, "first");
});

test("the server refuses to bind to anything but 127.0.0.1", async (t) => {
  const { config } = project(t);
  for (const host of ["0.0.0.0", "::", "::1", "localhost", "192.168.0.10", ""]) {
    await assert.rejects(startDashboard({ config, host, port: 0 }), /binds to 127\.0\.0\.1 only/, host);
  }
  const dashboard = await serve(t, { config, host: "127.0.0.1" });
  assert.match(dashboard.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
});

test("the page is self-contained, and other hosts, methods and paths are refused", async (t) => {
  const { config } = project(t);
  const dashboard = await serve(t, { config });
  const page = await fetch(dashboard.url);
  assert.equal(await page.text(), PAGE);
  assert.match(page.headers.get("content-security-policy")!, /default-src 'none'/);
  assert.doesNotMatch(PAGE, /<script src|<link|@import|innerHTML/);
  // The script at least parses.
  new Function(/<script>([\s\S]*)<\/script>/.exec(PAGE)![1]!);
  assert.equal((await fetch(`${dashboard.url}nope`)).status, 404);
  assert.equal((await fetch(`${dashboard.url}summary`, { method: "POST" })).status, 405);
  const status = await new Promise((resolve) =>
    request(`${dashboard.url}summary`, { headers: { host: "evil.example" } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).end(),
  );
  assert.equal(status, 403);
});

test("the dashboard command serves until it is stopped", { timeout: 30_000 }, async (t) => {
  const { dir } = project(t);
  const out: string[] = [];
  const err: string[] = [];
  const output = { out: (text: string) => out.push(text), err: (text: string) => err.push(text) };
  const stop = new AbortController();
  const served = run(["dashboard", "--port", "0"], output, dir, statfs, stop.signal);
  while (out.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  const url = /http:\S+/.exec(out[0]!)![0];
  assert.equal((await fetch(`${url}summary`)).status, 200);
  stop.abort();
  assert.equal(await served, 0);
  assert.equal(await run(["dashboard", "--port", "70000"], output, dir), 2);
  assert.equal(await run(["dashboard", "--night", "none"], output, dir), 1);
  assert.match(err.join("\n"), /There is no night none/);
});
