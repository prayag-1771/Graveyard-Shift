// Scheduling, resume on boot, staying awake and noticing sleep. SPEC.md section 22.
// The real schtasks, powercfg and keep-awake commands are never run: stand-ins take their place.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { keepAwake, LID_WARNING, lidWarning, mergeSleeps, watchSleep, type System } from "../src/awake.ts";
import { run, type Machine } from "../src/cli.ts";
import { validateConfig } from "../src/config.ts";
import type { NightLog } from "../src/log.ts";
import { runNight } from "../src/night.ts";
import { enqueueMutateUnit, openQueue } from "../src/queue.ts";
import { writeMorningReport } from "../src/report/morningReport.ts";
import { installSchedule, removeSchedule } from "../src/schedule.ts";
import { makeProject, projectConfig } from "./fixtures/night-project.ts";

function project(t: TestContext) {
  const dir = makeProject(["a"]);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = path.join(dir, "graveyard.config.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), writer: "omega" }));
  return dir;
}

function captured() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, output: { out: (text: string) => out.push(text), err: (text: string) => err.push(text) } };
}

/** Stands in for schtasks and keeps the task definitions it was given. */
function schtasks(exitCode: (args: string[]) => number = () => 0) {
  const calls: { command: string; args: string[] }[] = [];
  const definitions: string[] = [];
  const system: System = {
    platform: "win32",
    env: { SystemRoot: "C:\\Windows", USERNAME: "crew", USERDOMAIN: "BOX" },
    exec: async (command, args) => {
      calls.push({ command, args });
      const xml = args[args.indexOf("/XML") + 1];
      if (args.includes("/XML")) definitions.push(readFileSync(xml!, "utf16le"));
      return { exitCode: exitCode(args), output: "denied" };
    },
  };
  return { calls, definitions, system };
}

const request = { rootDir: "C:\\crew & co", at: "01:30", until: "08:30", now: () => new Date(2026, 11, 23).getTime() };

test("install creates the two tasks with argument arrays", async () => {
  const { calls, definitions, system } = schtasks();
  const lines = await installSchedule({ ...request, config: "my config.json" }, system);
  assert.equal(lines.length, 2);
  assert.deepEqual(
    calls.map(({ command, args }) => [command, args.slice(0, 4), args.slice(5)]),
    ["GraveyardShift-Night", "GraveyardShift-Resume"].map((name) => [
      "C:\\Windows\\System32\\schtasks.exe",
      ["/Create", "/TN", name, "/XML"],
      ["/F"],
    ]),
  );
  const [night, resume] = definitions as [string, string];
  assert.match(night, /<StartBoundary>2026-12-23T01:30:00<\/StartBoundary>/);
  assert.match(night, /<DaysInterval>1<\/DaysInterval>/);
  assert.match(night, /cli\.ts&quot; night --until 08:30 --config &quot;my config\.json&quot;<\/Arguments>/);
  assert.match(night, /<WorkingDirectory>C:\\crew &amp; co<\/WorkingDirectory>/);
  assert.match(night, /<DisallowStartIfOnBatteries>false/);
  assert.match(resume, /<LogonTrigger><Enabled>true<\/Enabled><UserId>BOX\\crew<\/UserId>/);
  assert.match(resume, /night --resume-only --until 08:30/);
  await assert.rejects(installSchedule(request, schtasks(() => 1).system), /could not create GraveyardShift-Night: denied/);
});

test("remove deletes both tasks, and one that is not there is not an error", async () => {
  const done = schtasks();
  await removeSchedule(done.system);
  assert.deepEqual(
    done.calls.map((call) => call.args),
    [["/Delete", "/TN", "GraveyardShift-Night", "/F"], ["/Delete", "/TN", "GraveyardShift-Resume", "/F"]],
  );
  assert.deepEqual(await removeSchedule(schtasks(() => 1).system), [
    "GraveyardShift-Night was not installed.",
    "GraveyardShift-Resume was not installed.",
  ]);
  const stuck = schtasks((args) => (args[0] === "/Delete" ? 1 : 0));
  await assert.rejects(removeSchedule(stuck.system), /could not remove GraveyardShift-Night/);
});

test("Linux and macOS get the crontab lines, and nothing is run", async () => {
  const system: System = { platform: "linux", exec: async () => assert.fail("nothing may run") };
  const [, night, resume] = await installSchedule({ ...request, rootDir: "/srv/it's 100%" }, system);
  assert.match(night!, /^30 1 \* \* \* cd '\/srv\/it'\\''s 100\\%' && .*cli\.ts' 'night' '--until' '08:30'$/);
  assert.match(resume!, /^@reboot cd .* 'night' '--resume-only' '--until' '08:30'$/);
  assert.match((await removeSchedule(system))[0]!, /crontab -e/);
});

test("the schedule commands read the config and check their options", async (t) => {
  const dir = project(t);
  const { calls, system } = schtasks();
  const { out, err, output } = captured();
  const go = (...argv: string[]) => run(argv, output, dir, undefined, undefined, system);
  assert.equal(await go("schedule", "install", "--at", "01:30"), 0);
  assert.equal(calls.length, 2);
  assert.match(out.join("\n"), new RegExp(`until ${projectConfig(dir).until}`));
  assert.equal(await go("schedule", "remove"), 0);
  assert.equal(await go("schedule", "install"), 2);
  assert.equal(await go("schedule", "install", "--at", "25:00"), 2);
  assert.equal(await go("schedule"), 2);
  assert.match(err.join("\n"), /--at HH:MM is needed/);
});

const clock = (time: number) => new Date(time).toTimeString().slice(0, 5);
const HOUR = 3_600_000;

test("--resume-only exits at once unless an unfinished night is inside its window", async (t) => {
  const dir = project(t);
  let nights = 0;
  const machine: Machine = { platform: "linux", night: async () => (nights++, "finished") };
  const nightDir = path.join(dir, "runs", "2026-12-23");
  const state = (value: object) => writeFileSync(path.join(nightDir, "night.json"), JSON.stringify(value));
  const until = clock(Date.now() + 2 * HOUR);
  const resume = async () => {
    const { out, output } = captured();
    const argv = ["night", "--resume-only", "--until", until];
    assert.equal(await run(argv, output, dir, undefined, undefined, machine), 0);
    return out.join("\n");
  };

  assert.match(await resume(), /no night has run yet/);
  mkdirSync(nightDir, { recursive: true });
  state({ startedAt: Date.now() - HOUR });
  assert.match(await resume(), /has no queue/);
  const queue = openQueue(nightDir);
  enqueueMutateUnit(queue, projectConfig(dir).units[0]!, "normal");
  queue.close?.();
  state({ startedAt: Date.now() - HOUR, finishedAt: Date.now() });
  assert.match(await resume(), /is finished/);
  state({ startedAt: Date.now() - 26 * HOUR });
  assert.match(await resume(), /window of night 2026-12-23 has passed/);
  assert.equal(nights, 0);
  state({ startedAt: Date.now() - HOUR });
  await resume();
  assert.equal(nights, 1);
});

/** A log that keeps its messages. */
function memoryLog() {
  const lines: string[] = [];
  const log: NightLog = { log: (_agent, message) => void lines.push(message), note: () => {} };
  return { lines, log };
}

function child() {
  const events = new EventEmitter();
  const spawned: { command: string; args: string[] }[] = [];
  let killed = 0;
  const fake = Object.assign(events, { kill: () => killed++, unref: () => {} });
  const spawn: System["spawn"] = (command, args) => (spawned.push({ command, args }), fake);
  return { events, spawned, spawn, killed: () => killed };
}

test("the keep-awake child gets the right command on each platform, and is let go", (t) => {
  const bin = project(t);
  writeFileSync(path.join(bin, "systemd-inhibit"), "");
  const start = (platform: NodeJS.Platform) => {
    const stand = child();
    const { lines, log } = memoryLog();
    const release = keepAwake(log, { platform, pid: 42, spawn: stand.spawn, env: { PATH: bin, SystemRoot: "C:\\Windows" } });
    stand.events.emit("spawn");
    release();
    stand.events.emit("exit", null);
    assert.equal(stand.killed(), 1);
    assert.deepEqual(lines, ["keeping the machine awake while the night runs"]);
    return stand.spawned[0]!;
  };
  const windows = start("win32");
  assert.equal(windows.command, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.match(windows.args.at(-1)!, /SetThreadExecutionState\(\[uint32\]2147483649\)[\s\S]*Get-Process -Id 42 /);
  assert.deepEqual(start("darwin"), { command: "caffeinate", args: ["-i", "-w", "42"] });
  const linux = start("linux");
  assert.equal(linux.command, "systemd-inhibit");
  assert.equal(linux.args[0], "--what=idle:sleep");
  assert.match(linux.args.at(-1)!, /kill -0 42/);
});

test("a machine that cannot be kept awake is logged, never thrown", () => {
  const reasons = (system: System, emit?: (events: EventEmitter) => void) => {
    const stand = child();
    const { lines, log } = memoryLog();
    keepAwake(log, { spawn: stand.spawn, ...system });
    emit?.(stand.events);
    return lines;
  };
  const failed = /^could not keep the machine awake: /;
  const throwing: System["spawn"] = () => {
    throw new Error("EPERM");
  };
  assert.match(reasons({ platform: "darwin", spawn: throwing })[0]!, /awake: EPERM$/);
  assert.match(reasons({ platform: "darwin" }, (events) => events.emit("error", new Error("ENOENT")))[0]!, /ENOENT$/);
  assert.match(reasons({ platform: "win32" }, (events) => events.emit("exit", 1))[0]!, /powershell\.exe exited with code 1$/);
  assert.match(reasons({ platform: "linux", env: { PATH: "" } })[0]!, /systemd-inhibit is not on PATH$/);
  assert.match(reasons({ platform: "aix" })[0]!, failed);
});

test("awake is an optional boolean", () => {
  const raw = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "graveyard.config.json"), "utf8"));
  delete raw.awake;
  assert.equal(validateConfig(raw).awake, undefined);
  assert.equal(validateConfig({ ...raw, awake: false }).awake, false);
  assert.throws(() => validateConfig({ ...raw, awake: "no" }), /awake/);
});

/** What `powercfg /qh SCHEME_CURRENT SUB_BUTTONS LIDACTION` printed on a Windows 11 laptop. */
const POWERCFG = `Power Scheme GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (Balanced)
  GUID Alias: SCHEME_BALANCED
  Subgroup GUID: 4f971e89-eebd-4455-a8de-9e59040e7347  (Power buttons and lid)
    GUID Alias: SUB_BUTTONS
    Power Setting GUID: 5ca83367-6e45-459f-a27b-476b1d01c936  (Lid close action)
      GUID Alias: LIDACTION
      Possible Setting Index: 000
      Possible Setting Friendly Name: Do nothing
      Possible Setting Index: 001
      Possible Setting Friendly Name: Sleep
      Possible Setting Index: 002
      Possible Setting Friendly Name: Hibernate
      Possible Setting Index: 003
      Possible Setting Friendly Name: Shut down
    Current AC Power Setting Index: 0x00000001
    Current DC Power Setting Index: 0x00000001
`.replaceAll("\n", "\r\n");

const lid = (ac: number, dc: number) =>
  POWERCFG.replace(/(AC Power Setting Index: 0x0000000)1/, `$1${ac}`).replace(/(DC Power Setting Index: 0x0000000)1/, `$1${dc}`);

test("the lid warning is given for sleep and hibernate, not for doing nothing", async () => {
  const ask = (quick: string, hidden = quick) => {
    const queries: string[] = [];
    const exec: System["exec"] = async (_command, args) => {
      queries.push(args[0]!);
      return { exitCode: 0, output: args[0] === "/q" ? quick : hidden };
    };
    return lidWarning({ platform: "win32", exec }).then((warning) => ({ warning, queries }));
  };
  assert.equal((await ask(POWERCFG)).warning, LID_WARNING);
  assert.equal((await ask(lid(2, 2))).warning, LID_WARNING);
  assert.equal((await ask(lid(0, 1))).warning, LID_WARNING);
  assert.equal((await ask(lid(0, 0))).warning, undefined);
  // Where the setting is hidden, /q prints the scheme alone.
  const hidden = await ask(POWERCFG.split("\r\n").slice(0, 2).join("\r\n"), POWERCFG);
  assert.deepEqual(hidden, { warning: LID_WARNING, queries: ["/q", "/qh"] });
  assert.equal((await ask("")).warning, undefined);
  assert.equal(await lidWarning({ platform: "linux", exec: async () => assert.fail("not asked") }), undefined);
});

test("a timer gap of over two minutes is one sleep", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let time = 0;
  const slept: object[] = [];
  const stop = watchSleep((sleep) => slept.push(sleep), () => time);
  const tick = (after: number) => {
    time += after;
    t.mock.timers.tick(30_000);
  };
  tick(30_000);
  tick(120_000);
  tick(4 * HOUR);
  tick(30_000);
  stop();
  assert.deepEqual(slept, [{ from: 150_000, to: 150_000 + 4 * HOUR }]);
});

test("sleeps found twice are one, with the narrowest bounds", () => {
  const found = [{ from: 100, to: 900 }, { from: 90, to: 1000 }, { from: 2000, to: 3000 }];
  assert.deepEqual(mergeSleeps(found), [{ from: 100, to: 900 }, { from: 2000, to: 3000 }]);
});

test("a lease gap shows as one sleep in the report, and hours worked leave it out", (t) => {
  const dir = project(t);
  const nightDir = path.join(dir, "runs", "2026-12-23");
  mkdirSync(nightDir, { recursive: true });
  const at = (hours: number, minutes: number) => new Date(2026, 11, 23, hours, minutes).getTime();
  const line = (time: number, agent: string, message: string, detail?: object) =>
    JSON.stringify({ time: new Date(time).toISOString(), agent, message, detail });
  const write = (name: string, lines: string[]) => writeFileSync(path.join(nightDir, name), `${lines.join("\n")}\n`);
  /** A job leased, renewed once and, long after, found expired. */
  const held = (name: string, worker: number | undefined, from: number, renewed: number, expired: number) => {
    let time = from;
    const queue = openQueue(nightDir, { now: () => time, leaseMs: 90_000, ...(worker !== undefined && { worker }) });
    enqueueMutateUnit(queue, { name, source: `src/${name}.js`, tests: ["a.js"] }, "normal");
    const { leaseId } = queue.lease("w")!;
    time = renewed;
    queue.renewLease(leaseId);
    time = expired;
    queue.expireLeases();
    queue.close?.();
  };
  const report = () => readFileSync(writeMorningReport(nightDir, projectConfig(dir)).markdown, "utf8");
  write("events.jsonl", [
    line(at(1, 0), "scout", "ranked 1 units"),
    line(at(5, 20), "system", "lost the lease on a"),
  ]);
  held("a", undefined, at(1, 9), at(1, 10), at(5, 10));
  // Another worker's lease, held through the same sleep.
  held("b", 0, at(1, 8), at(1, 9), at(5, 11));
  let text = report();
  assert.deepEqual(text.match(/Slept: .*/g), ["Slept: 01:10 to 05:10 (4 h 0 min)"]);
  assert.match(text, /Hours worked: 0\.3\n/);

  // Both ways of finding it are merged.
  write("events.jsonl", [
    line(at(1, 0), "scout", "ranked 1 units"),
    line(at(5, 11), "system", "the machine slept from 01:10 to 05:11", { event: "slept", from: at(1, 10), to: at(5, 11) }),
    line(at(5, 20), "system", "lost the lease on a"),
  ]);
  assert.equal(report().match(/Slept: /g)?.length, 1);

  // A lease a later process expired was held by a dead process, not by a sleeping machine.
  write("events.jsonl", [line(at(1, 0), "scout", "ranked 1 units"), line(at(5, 9), "system", "restart: 0 done")]);
  rmSync(path.join(nightDir, "queue-w0.jsonl"));
  text = report();
  assert.doesNotMatch(text, /Slept: /);
});

test("a night attends while it runs, and lets go at the end", async (t) => {
  const dir = project(t);
  const seen: string[] = [];
  await runNight({
    config: projectConfig(dir),
    handlers: { "mutate-unit": async () => void seen.push("job") },
    prepare: async () => {},
    attend: async () => (seen.push("attend"), () => seen.push("release")),
  });
  assert.deepEqual(seen, ["attend", "job", "release"]);
});

/**
 * Reads the block-style YAML the workflow template uses (maps, lists, `|` blocks, plain and
 * quoted scalars) and throws on anything else. Not a general YAML parser: none is installed.
 */
function parseYaml(text: string): unknown {
  const lines = text.split(/\r?\n/);
  let next = 0;
  const indentOf = (line: string) => line.length - line.trimStart().length;
  const skip = () => {
    while (next < lines.length && /^\s*(#.*)?$/.test(lines[next]!)) next++;
  };
  const fail = (why: string): never => assert.fail(`line ${next + 1}: ${why}`);
  function scalar(value: string, indent: number): unknown {
    if (value === "|") {
      const block: string[] = [];
      while (next < lines.length && (lines[next]!.trim() === "" || indentOf(lines[next]!) > indent)) {
        block.push(lines[next++]!.trim());
      }
      return `${block.join("\n").trimEnd()}\n`;
    }
    const quoted = /^"((?:\\.|[^"\\])*)"$/.exec(value);
    if (quoted) return quoted[1];
    if (/^["'[\]{}&*!|>%@`]/.test(value) || /: | #|:$/.test(value)) fail(`not a plain scalar: ${value}`);
    return value;
  }
  function node(indent: number): unknown {
    skip();
    const list = lines[next]!.trimStart().startsWith("- ");
    const result: Record<string, unknown> = {};
    const items: unknown[] = [];
    for (skip(); next < lines.length && indentOf(lines[next]!) >= indent; skip()) {
      const line = lines[next]!;
      if (line.includes("\t") || indentOf(line) !== indent) fail("bad indentation");
      if (list) {
        if (!line.trimStart().startsWith("- ")) fail("not a list item");
        lines[next] = line.replace("- ", "  ");
        items.push(node(indent + 2));
        continue;
      }
      const entry = /^([\w-]+):(?: +(.*?))?\s*$/.exec(line.trim()) ?? fail("not a key");
      const [, key, value] = entry;
      if (Object.hasOwn(result, key!)) fail(`duplicate key ${key}`);
      next++;
      if (value) result[key!] = scalar(value, indent);
      else {
        skip();
        const inner = next < lines.length ? indentOf(lines[next]!) : 0;
        result[key!] = inner > indent ? node(inner) : null;
      }
    }
    return list ? items : result;
  }
  return node(0);
}

test("the workflow template parses as YAML and holds what the spec asks", () => {
  const file = path.join(import.meta.dirname, "..", "templates", "graveyard-nightly.yml");
  const workflow = parseYaml(readFileSync(file, "utf8")) as any;
  assert.ok(workflow.on.schedule[0].cron);
  assert.equal(workflow.concurrency.group, "graveyard-shift");
  const job = workflow.jobs.night;
  assert.equal(job["runs-on"], "self-hosted");
  const caches = job.steps.filter((step: any) => step.uses?.startsWith("actions/cache/"));
  assert.equal(caches.length, 2);
  for (const step of caches) {
    assert.match(step.with.key, /steps\.night\.outputs\.date/);
    assert.equal(step.with.path, "runs\nstate\n");
  }
  assert.equal(caches[1].if, "always()");
  assert.throws(() => parseYaml("a: b: c\n"));
  assert.throws(() => parseYaml("a:\n    b: 1\n  c: 2\n"));
});
