// --units, --night and --config: a short trial beside the real night.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { HELP, run } from "../src/cli.ts";
import { listNights, runNight, type NightOptions } from "../src/night.ts";
import { countJobs, enqueueMutateUnit, openQueue } from "../src/queue.ts";
import { git } from "../src/tools/git.ts";
import { makeProject, projectConfig, recordingHandler, calls } from "./fixtures/night-project.ts";

for (const role of ["AUTHOR", "COMMITTER"]) {
  process.env[`GIT_${role}_NAME`] = "Night Crew";
  process.env[`GIT_${role}_EMAIL`] = "crew@example.invalid";
}

const unit = (name: string) => ({ name, source: `src/${name}.js`, tests: [`test/${name}.test.js`] });
const ONE_AM = new Date(2026, 11, 23, 1, 0).getTime();

/** A project whose config has no sonar section, so that no command here reaches the network. */
function project(t: TestContext, units: string[], change: (config: any) => void = () => {}): string {
  const dir = makeProject(units);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = path.join(dir, "graveyard.config.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  delete config.sonar;
  config.writer = "omega";
  change(config);
  writeFileSync(file, JSON.stringify(config));
  return dir;
}

async function call(dir: string, ...argv: string[]) {
  let out = "";
  let err = "";
  const code = await run(argv, { out: (text) => (out += `${text}\n`), err: (text) => (err += text) }, dir);
  return { code, out, err };
}

const night = (dir: string, options: Partial<NightOptions>) =>
  runNight({ config: projectConfig(dir), handlers: {}, prepare: async () => {}, now: () => ONE_AM, until: "08:30", ...options });

const nightState = (dir: string, name: string) =>
  JSON.parse(readFileSync(path.join(dir, "runs", name, "night.json"), "utf8"));

test("the help text shows the three options", () => {
  for (const option of ["--units <name,name>", "--night <name>", "--config <path>"]) assert.ok(HELP.includes(option));
});

test("a bad night name, an empty list and an empty path are usage errors", async (t) => {
  const dir = project(t, ["a"]);
  for (const argv of [
    ["night", "--night", "../real"],
    ["night", "--night", "my trial"],
    ["night", "--night", "a.b"],
    ["status", "--night="],
    ["plan", "--units", " , "],
    ["plan", "--config="],
    ["report", "--units", "a"],
    ["setup-fork", "--night", "x"],
  ]) {
    assert.equal((await call(dir, ...argv)).code, 2, argv.join(" "));
  }
  assert.match((await call(dir, "night", "--night", "a/b")).err, /only letters, digits, "-" and "_"/);
  assert.equal(existsSync(path.join(dir, "runs")), false);
});

test("an unknown unit is an error that lists the valid names, and nothing is written", async (t) => {
  const dir = project(t, ["a", "b"]);
  for (const command of ["night", "plan", "status"]) {
    const result = await call(dir, command, "--units", "a,nope");
    assert.equal(result.code, 1, command);
    assert.match(result.err, /Unknown unit: nope\. Valid names: a, b/);
  }
  await assert.rejects(night(dir, { units: ["nope"] }), /Unknown unit/);
  assert.equal(existsSync(path.join(dir, "runs")), false);
});

test("--units limits plan and status", async (t) => {
  const dir = project(t, ["a", "b", "c"]);
  const planned = await call(dir, "plan", "--units", "c, a", "--night", "trial");
  assert.equal(planned.code, 0, planned.err);
  assert.match(planned.out, /2 units, ranked by line count/);
  assert.doesNotMatch(planned.out, /\bb \(/);
  assert.match(planned.out, /graveyard\/night-trial,/);

  const nightDir = path.join(dir, "runs", "2026-12-23");
  mkdirSync(nightDir, { recursive: true });
  const queue = openQueue(nightDir);
  for (const name of ["a", "b", "c"]) enqueueMutateUnit(queue, unit(name), "normal");
  queue.lease("w", { idempotencyKey: "unit:src/b.js" });
  queue.close?.();
  const status = await call(dir, "status", "--units", "a");
  assert.match(status.out, /mutate-unit +1 queued\n/);
  assert.match(status.out, /Current job: none/);
});

test("--units runs only those jobs and leaves the night open for the rest", async (t) => {
  const dir = project(t, ["a", "b"]);
  const nightDir = path.join(dir, "runs", "2026-12-23");
  const handlers = { "mutate-unit": recordingHandler(dir) };
  // A night that was stopped with both units queued.
  const stop = new AbortController();
  await night(dir, { signal: stop.signal, handlers: { "mutate-unit": async () => stop.abort() } });
  assert.deepEqual(countJobs(openQueue(nightDir))["mutate-unit"], { done: 1, queued: 1 });
  const left = openQueue(nightDir).list({ state: "queued" })[0]!.payload.unit as { name: string };
  const other = left.name === "a" ? "b" : "a";

  await night(dir, { handlers, units: [other] });
  assert.equal(existsSync(path.join(dir, "calls.txt")), false);
  assert.equal(nightState(dir, "2026-12-23").finishedAt, undefined);

  await night(dir, { handlers });
  assert.deepEqual(calls(dir), [left.name]);
  assert.equal(nightState(dir, "2026-12-23").finishedAt, ONE_AM);
});

test("a named night is kept apart from the dated one", async (t) => {
  const dir = project(t, ["a"]);
  const handlers = { "mutate-unit": recordingHandler(dir) };
  await night(dir, { night: "trial_1", handlers });
  assert.deepEqual(listNights(path.join(dir, "runs")), []);
  assert.equal(nightState(dir, "trial_1").finishedAt, ONE_AM);
  assert.match((await call(dir, "status")).out, /No night has run yet/);
  assert.match((await call(dir, "status", "--night", "trial_1")).out, /Night trial_1\n {2}mutate-unit +1 done/);
  assert.match((await call(dir, "status", "--night", "other")).out, /Night other has not run yet/);

  await night(dir, { handlers });
  assert.deepEqual(calls(dir), ["a", "a"]);

  const report = await call(dir, "report", "--night", "trial_1");
  assert.equal(report.code, 0, report.err);
  assert.match(readFileSync(path.join(dir, "runs", "trial_1", "morning-report.md"), "utf8"), /graveyard\/night-trial_1/);
  assert.match((await call(dir, "report", "--night", "none")).err, /There is no night none/);
});

test("--config loads another file, with its paths resolved from the repository root", async (t) => {
  const dir = project(t, ["a"]);
  mkdirSync(path.join(dir, "configs"));
  renameSync(path.join(dir, "graveyard.config.json"), path.join(dir, "configs", "trial.json"));
  for (const file of ["configs/trial.json", path.join(dir, "configs", "trial.json")]) {
    const result = await call(dir, "plan", "--config", file);
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /1 units/);
  }
  assert.match((await call(dir, "status", "--config", "missing.json")).err, /Config file not found: .*missing\.json/);
  writeFileSync(path.join(dir, "bad.json"), "{}");
  assert.match((await call(dir, "plan", "--config", "bad.json")).err, /Invalid .*bad\.json:/);
});

test("command-line and config text cannot forge console lines", async (t) => {
  const dir = project(t, ["a"], (config) => (config.github.owner = "me\r\nforged\u001b[2J"));
  const hostile = "x\r\nforged\u001b[31m";
  for (const argv of [[hostile], ["plan", `--${hostile}`], ["plan", "--units", hostile], ["plan", "--config", `${hostile}.json`]]) {
    const { err } = await call(dir, ...argv);
    assert.doesNotMatch(err, /\u001b|\r|\nforged/, JSON.stringify(argv));
  }
  const planned = await call(dir, "plan");
  assert.equal(planned.code, 0, planned.err);
  assert.match(planned.out, /push to me forged \[2J\//);
  assert.doesNotMatch(planned.out, /\u001b|\r|\nforged/);

  // The real console gets one call per line.
  const printed = t.mock.method(console, "error", () => {});
  await run([hostile], undefined, dir);
  for (const { arguments: args } of printed.mock.calls) assert.doesNotMatch(String(args[0]), /[\r\n\u001b]/);
  assert.equal(printed.mock.calls[0]!.arguments[0], "Unknown command: x forged [31m");
});

test("--config must be an existing .json file inside the repository", async (t) => {
  const dir = project(t, ["a"]);
  const valid = readFileSync(path.join(dir, "graveyard.config.json"), "utf8");
  const outside = mkdtempSync(path.join(tmpdir(), "graveyard-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  // Valid configs, so that only their location can be the reason to refuse them.
  writeFileSync(path.join(outside, "x.json"), valid);
  const sibling = `${dir}-x.json`;
  writeFileSync(sibling, valid);
  t.after(() => rmSync(sibling, { force: true }));
  // A junction needs no special rights on Windows; elsewhere this is an ordinary symlink.
  symlinkSync(outside, path.join(dir, "linked"), "junction");

  for (const file of [`../${path.basename(sibling)}`, "../x.json", path.join(outside, "x.json"), "linked/x.json"]) {
    const result = await call(dir, "plan", "--config", file);
    assert.equal(result.code, 1, file);
    assert.match(result.err, /--config: .* resolves outside the repository/, file);
  }
  writeFileSync(path.join(dir, "config.txt"), valid);
  mkdirSync(path.join(dir, "folder.json"));
  for (const file of ["config.txt", ".env", "folder.json"]) {
    assert.match((await call(dir, "plan", "--config", file)).err, /is not a \.json file/, file);
  }
  assert.match((await call(dir, "plan", "--config", "none.json")).err, /Config file not found/);
});

test("--night cannot follow a link out of the repository", async (t) => {
  const dir = project(t, ["a"]);
  const outside = mkdtempSync(path.join(tmpdir(), "graveyard-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "runs"));
  symlinkSync(outside, path.join(dir, "runs", "elsewhere"), "junction");
  for (const command of ["night", "plan", "status", "report"]) {
    const result = await call(dir, command, "--night", "elsewhere");
    assert.equal(result.code, 1, command);
    assert.match(result.err, /--night: .* resolves outside the repository/);
  }
  assert.deepEqual(readdirSync(outside), []);
});

test("--ledger takes a plain name only, and cannot follow a link elsewhere", async (t) => {
  const dir = project(t, ["a"]);
  for (const command of ["night", "status", "report"]) {
    for (const name of ["../x", ".x", "a/b", "x".repeat(65), ""]) {
      assert.equal((await call(dir, command, `--ledger=${name}`)).code, 2, `${command} ${name}`);
    }
  }
  assert.equal((await call(dir, "plan", "--ledger", "x")).code, 2);
  assert.equal((await call(dir, "status", "--ledger", "trial-1.a_b")).code, 0);
  assert.equal(existsSync(path.join(dir, "runs")), false);

  const outside = mkdtempSync(path.join(tmpdir(), "graveyard-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "state"));
  symlinkSync(outside, path.join(dir, "state", "dayjs"), "junction");
  for (const command of ["night", "status", "report"]) {
    const result = await call(dir, command, "--ledger", "trial");
    assert.equal(result.code, 1, command);
    assert.match(result.err, /--ledger: .* resolves outside the repository/);
  }
  assert.equal(existsSync(path.join(dir, "runs")), false);
});

test("night takes all three options from the command line", async (t) => {
  const dir = project(t, ["a", "b"]);
  const origin = path.join(dir, "origin");
  mkdirSync(origin);
  // The install step puts a stand-in for Stryker in the target: it reports no mutants.
  const stryker =
    "const fs = require('node:fs'); const c = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));" +
    "fs.writeFileSync(c.jsonReporter.fileName, JSON.stringify({ files: {} }));";
  writeFileSync(
    path.join(origin, "install.js"),
    "const fs = require('node:fs'); const bin = 'node_modules/@stryker-mutator/core/bin';" +
      `fs.mkdirSync(bin, { recursive: true }); fs.writeFileSync(bin + '/stryker.js', ${JSON.stringify(stryker)});`,
  );
  await git(origin, ["init", "--quiet", "--initial-branch=dev"]);
  await git(origin, ["add", "."]);
  await git(origin, ["commit", "--quiet", "-m", "first"]);
  const file = path.join(dir, "graveyard.config.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  config.target = { ...config.target, repo: origin, install: "node install.js" };
  writeFileSync(path.join(dir, "trial.json"), JSON.stringify(config));
  rmSync(file);

  // Far enough ahead that the night does not wrap up at once.
  const until = `${String((new Date().getHours() + 12) % 24).padStart(2, "0")}:00`;
  const result = await call(dir, "night", "--config", "trial.json", "--night", "trial", "--units", "b", "--until", until);

  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /ranked 1 units/);
  assert.match(result.out, /b: 0 mutants/);
  const branch = await git(path.join(dir, "work", "target"), ["branch", "--show-current"]);
  assert.equal(branch.trim(), "graveyard/night-trial");
  assert.ok(existsSync(path.join(dir, "runs", "trial", "morning-report.md")));
  assert.deepEqual(listNights(path.join(dir, "runs")), []);
});
