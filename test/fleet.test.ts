// A fleet of targets. SPEC.md section 21. No network, no models and no Stryker.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { run } from "../src/cli.ts";
import { loadConfig, validateConfig } from "../src/config.ts";
import { summarize } from "../src/dashboard/summary.ts";
import { allot, fleetViews, runFleet } from "../src/fleet.ts";
import type { Handlers, NightContext } from "../src/night.ts";
import { enqueueKillMutant, unitOf } from "../src/queue.ts";
import { restoreSharedLeftovers } from "../src/tools/mutantPatch.ts";
import { makeTarget, mutant } from "./fixtures/kill-project.ts";
import { makeProject } from "./fixtures/night-project.ts";

const MINUTE = 60_000;
const statfs = async () => ({ bavail: 2048, bsize: 1024 * 1024 });

/** A project whose config has `alpha` (one unit) and `beta` (two units, weight 3). */
function project(t: TestContext) {
  const dir = makeProject(["a"]);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = path.join(dir, "graveyard.config.json");
  const { target, units: _units, github: _github, sonar, ...rest } = JSON.parse(readFileSync(file, "utf8"));
  const entry = (name: string, unitNames: string[], extra: object = {}) => ({
    ...target,
    name,
    dir: `work/${name}`,
    units: unitNames.map((unit) => ({ name: unit, source: `src/${unit}.js`, tests: [`test/${unit}.test.js`] })),
    github: { owner: "crew", repo: name },
    ...extra,
  });
  const raw = {
    ...rest,
    sonar,
    until: "05:00",
    budgetUsd: 8,
    targets: [entry("alpha", ["a"]), entry("beta", ["b", "c"], { weight: 3, sonar: { projectKey: "beta-key" } })],
  };
  writeFileSync(file, JSON.stringify(raw));
  const config = loadConfig({ rootDir: dir, env: {} });
  const nightDir = path.join(dir, "runs", "2026-12-23");
  const read = (...parts: string[]) => readFileSync(path.join(nightDir, ...parts), "utf8");
  return { dir, file, raw, config, nightDir, read };
}

test("a config with only `target` is a fleet of one, and `targets` carries each one's own parts", (t) => {
  const { config, raw } = project(t);
  const single = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "graveyard.config.json"), "utf8"));
  const one = validateConfig(single);
  assert.equal(one.targets, undefined);
  assert.deepEqual(
    fleetViews({ ...one, rootDir: ".", env: {} }).map((view) => [view.name, view.weight]),
    [[single.target.name, 1]],
  );

  const [alpha, beta] = fleetViews(config);
  assert.deepEqual([alpha!.name, alpha!.weight, beta!.name, beta!.weight], ["alpha", 1, "beta", 3]);
  assert.deepEqual(beta!.config.units.map((unit) => unit.name), ["b", "c"]);
  assert.deepEqual(beta!.config.github, { owner: "crew", repo: "beta" });
  // Only a target with a project of its own uses SonarQube.
  assert.equal(alpha!.config.sonar, undefined);
  if (raw.sonar) assert.equal(beta!.config.sonar?.projectKey, "beta-key");
  assert.equal(config.target.name, "alpha");

  const invalid = (change: object, message: RegExp) => assert.throws(() => validateConfig({ ...raw, ...change }), message);
  invalid({ target: {} }, /target: belongs in each entry of targets/);
  invalid({ targets: [] }, /targets: /);
  invalid({ targets: [raw.targets[0], raw.targets[0]] }, /targets\[1\]\.name: duplicate target/);
  invalid({ targets: [raw.targets[0], { ...raw.targets[1], dir: "work/alpha-w1" }] }, /targets\[1\]\.dir: overlaps/);
  invalid({ targets: [{ ...raw.targets[0], weight: 0, name: "a b" }] }, /targets\[0\]\.name[\s\S]*targets\[0\]\.weight/);
});

test("time and budget are split by weight, and what is left is handed over", () => {
  const base = { now: 0, end: 240 * MINUTE, totalWeight: 4, budgetUsd: 8, spentUsd: 0, ownSpentUsd: 0 };
  const first = allot({ ...base, weight: 3, remainingWeight: 4 });
  assert.deepEqual(first, { deadline: 180 * MINUTE, budgetUsd: 6, wrapUpMs: 33.75 * MINUTE });
  // The first finished after 30 minutes and spent a dollar: the last gets all the rest.
  const last = allot({ ...base, now: 30 * MINUTE, weight: 1, remainingWeight: 1, spentUsd: 1 });
  assert.deepEqual(last, { deadline: 240 * MINUTE, budgetUsd: 7, wrapUpMs: 11.25 * MINUTE });
  // What the target had already spent stays part of its own budget.
  assert.equal(allot({ ...base, weight: 1, remainingWeight: 2, spentUsd: 4, ownSpentUsd: 1 }).budgetUsd, 3);
  assert.equal(allot({ ...base, now: 300 * MINUTE, weight: 1, remainingWeight: 2, spentUsd: 9 }).budgetUsd, 0);
});

/** Scans each unit and "kills" one mutant of it, spending a dollar. */
function handlers(seen: { target: string; budgetUsd: number }[], clock: { now: number }): Handlers {
  const note = (context: NightContext) => {
    const { name } = context.config.target;
    if (!seen.some((each) => each.target === name)) seen.push({ target: name, budgetUsd: context.budgetUsd });
  };
  return {
    "mutate-unit": async (item, context) => {
      note(context);
      clock.now += 10 * MINUTE;
      const unit = unitOf(item);
      enqueueKillMutant(context.queue, unit, { ...mutant, file: unit.source }, item.priority);
    },
    "kill-mutant": async (item, context) => {
      context.spend(1);
      return { verdict: "killed", commit: `c-${unitOf(item).name}`, bug: `bug of ${unitOf(item).name}`, testName: "t" };
    },
  };
}

const night = (config: ReturnType<typeof loadConfig>, extra: Partial<Parameters<typeof runFleet>[0]>) =>
  runFleet({ config, handlers: {}, prepare: async () => {}, statfs, ...extra });

test("two targets run by rank, hand over, and get one report with a section each", async (t) => {
  const { config, nightDir, read, dir } = project(t);
  const clock = { now: new Date(2026, 11, 23, 1, 0).getTime() };
  const seen: { target: string; budgetUsd: number }[] = [];
  const finished: string[] = [];
  const result = await night(config, {
    handlers: handlers(seen, clock),
    now: () => clock.now,
    finish: async (context) => {
      assert.equal(context.night, "2026-12-23");
      assert.equal(context.nightDir, path.join(nightDir, context.config.target.name));
      finished.push(context.config.github.repo);
    },
  });
  assert.equal(result, "finished");
  // beta has two units, so it ranks first and, with 3 of 4 weights, gets 6 of the 8 dollars.
  // It spends 2 of them, so alpha gets all the 6 that are left.
  assert.deepEqual(seen, [
    { target: "beta", budgetUsd: 6 },
    { target: "alpha", budgetUsd: 6 },
  ]);
  assert.deepEqual(finished, ["beta", "alpha"]);
  const state = JSON.parse(read("night.json"));
  assert.deepEqual(state.order, ["beta", "alpha"]);
  assert.equal(state.slots.beta.deadline, new Date(2026, 11, 23, 4, 0).getTime());
  assert.equal(state.slots.alpha.deadline, new Date(2026, 11, 23, 5, 0).getTime());
  assert.ok(state.finishedAt);
  for (const name of ["alpha", "beta"]) {
    assert.ok(existsSync(path.join(nightDir, name, "queue.jsonl")), name);
    assert.ok(existsSync(path.join(nightDir, name, "night-shift.log")), name);
    assert.ok(!existsSync(path.join(nightDir, name, "morning-report.md")), name);
    assert.ok(existsSync(path.join(dir, "state", name, "ledger.jsonl")), name);
  }

  const report = read("morning-report.md");
  assert.match(report, /## Fleet summary[\s\S]*Targets: 2[\s\S]*Mutants killed: 3[\s\S]*Model spend: \$3\.00 of \$8\.00/);
  assert.match(report, /\| beta \| ran \| 2 \| 2 \|/);
  assert.match(report, /\| alpha \| ran \| 1 \| 1 \|/);
  const [, beta, alpha] = report.split(/^## (?:beta|alpha)$/m);
  assert.match(beta!, /### Bugs your tests now catch[\s\S]*bug of b/);
  assert.doesNotMatch(beta!, /bug of a\b/);
  assert.match(alpha!, /bug of a/);
  assert.match(alpha!, /git checkout graveyard\/night-2026-12-23/);
  assert.match(read("morning-report.html"), /<h3>Needs you<\/h3>/);

  // The night's own log has every target's lines, which the dashboard adds up.
  assert.match(read("night-shift.log"), /\[beta\] [\s\S]*\[alpha\] /);
  const summary = summarize(read("events.jsonl"), { now: clock.now, budgetUsd: config.budgetUsd });
  assert.equal(summary.spentUsd, 3);
  assert.equal(summary.budgetUsd, 8);
  assert.deepEqual(summary.counts["kill-mutant"], { done: 3 });
  assert.deepEqual(summary.units.map((unit) => unit.name).sort(), ["alpha/a", "beta/b", "beta/c"]);

  // status and report read the fleet's folders.
  const out: string[] = [];
  const output = { out: (text: string) => out.push(text), err: (text: string) => out.push(text) };
  assert.equal(await run(["status", "--night", "2026-12-23"], output, dir, statfs), 0);
  assert.match(out.join("\n"), /Target alpha[\s\S]*Target beta[\s\S]*Money spent: \$3\.00 of \$8\.00/);
  rmSync(path.join(nightDir, "morning-report.md"));
  assert.equal(await run(["report", "--night", "2026-12-23"], output, dir, statfs), 0);
  assert.match(read("morning-report.md"), /## Fleet summary/);
});

test("a target that fails does not cost the others their night, and runs again later", async (t) => {
  const { config, read } = project(t);
  const ran: string[] = [];
  let broken = true;
  const options = {
    now: () => new Date(2026, 11, 23, 1, 0).getTime(),
    handlers: { "mutate-unit": async (item: Parameters<typeof unitOf>[0]) => void ran.push(unitOf(item).name) },
    prepare: async ({ config, queue }: NightContext) => {
      if (broken && config.target.name === "beta") throw new Error("clone failed");
      assert.ok(queue);
    },
    finish: async () => {},
  };
  await assert.rejects(night(config, options), /These targets failed: beta/);
  assert.deepEqual(ran, ["a"]);
  assert.match(read("morning-report.md"), /Problem: clone failed/);
  assert.equal(JSON.parse(read("night.json")).finishedAt, undefined);

  broken = false;
  assert.equal(await night(config, options), "finished");
  // alpha is done and is not run again.
  assert.deepEqual(ran.sort(), ["a", "b", "c"]);
  assert.doesNotMatch(read("morning-report.md"), /Problem:/);
  assert.ok(JSON.parse(read("night.json")).finishedAt);
});

test("a disk that fills up between targets stops the next one", async (t) => {
  const { config, read, nightDir } = project(t);
  for (const [freeMb, outcome] of [[1, "finished"], [0, "stopped"]] as const) {
    rmSync(nightDir, { recursive: true, force: true });
    let free = 2048;
    const result = await night(config, {
      statfs: async () => ({ bavail: free, bsize: 1024 * 1024 }),
      now: () => new Date(2026, 11, 23, 1, 0).getTime(),
      handlers: { "mutate-unit": async () => {} },
      finish: async () => void (free = freeMb),
    });
    assert.equal(result, outcome);
    assert.ok(!existsSync(path.join(nightDir, "alpha")));
    assert.equal(JSON.parse(read("night.json")).finishedAt, undefined);
  }
  assert.match(read("night-shift.log"), /disk almost full/);
});

test("a patch journal in a night's own folder is restored in whichever target has the file", async (t) => {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const targetDir = path.join(dir, "work", "target");
  const source = path.join(targetDir, "src", "math.js");
  const original = readFileSync(source, "utf8");
  writeFileSync(source, "patched\n");
  const old = path.join(dir, "runs", "2026-12-22");
  mkdirSync(old, { recursive: true });
  writeFileSync(path.join(old, "patch.json"), JSON.stringify({ file: "src/math.js", mutantKey: "k" }));

  const restored = await restoreSharedLeftovers(path.join(dir, "runs"), [path.join(dir, "work", "none"), targetDir]);
  assert.deepEqual(restored, ["src/math.js"]);
  assert.equal(readFileSync(source, "utf8"), original);
  assert.ok(!existsSync(path.join(old, "patch.json")));
});

test("--units runs only its targets and leaves the night open", async (t) => {
  const { config, read, nightDir } = project(t);
  const ran: string[] = [];
  await night(config, {
    units: ["a"],
    now: () => new Date(2026, 11, 23, 1, 0).getTime(),
    handlers: { "mutate-unit": async (item) => void ran.push(unitOf(item).name) },
  });
  assert.deepEqual(ran, ["a"]);
  assert.ok(!existsSync(path.join(nightDir, "beta")));
  assert.equal(JSON.parse(read("night.json")).finishedAt, undefined);
});
