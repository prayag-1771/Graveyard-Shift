// Adding tests to a graveyard file without losing any. SPEC.md sections 7 and 10. No network.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { writerTools } from "../src/agents/omegaWriter.ts";
import { killMutantJob } from "../src/jobs/killMutant.ts";
import { createNightLog } from "../src/log.ts";
import type { NightContext } from "../src/night.ts";
import { enqueueKillMutant, openQueue } from "../src/queue.ts";
import { git } from "../src/tools/git.ts";
import { newGraveyard, parses, putBack } from "../src/tools/graveyardFile.ts";
import { graveyardFile, makeTarget, mutant, testName, triageModel, unit } from "./fixtures/kill-project.ts";
import { projectConfig } from "./fixtures/night-project.ts";

const old = 'test("graveyard: old at L1 keeps its sum", () => expect(add(1, 1)).toBe(2));';

async function setup(t: TestContext) {
  const dir = await makeTarget();
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const targetDir = path.join(dir, "work", "target");
  const file = path.join(targetDir, graveyardFile);
  const read = () => readFileSync(file, "utf8");
  const tool = (existingTestFile = unit.tests[0]!) => {
    const request = { task: "", targetDir, graveyardFile, testCommand: "node {tests}", existingTestFile };
    const add = writerTools(request).find((each) => each.name === "add_graveyard_test")!;
    return (code: string) => add.execute({ code }, {} as never);
  };
  return { dir, targetDir, file, read, tool };
}

test("add_graveyard_test drops duplicate imports and keeps every earlier test byte for byte", async (t) => {
  const { file, read, tool } = await setup(t);
  const before = `import dayjs from '../src'\r\nconst { add } = require("../src/math.js");\r\n\r\n${old}\r\n`;
  writeFileSync(file, before);
  const add = tool();
  const mine = 'test("graveyard: new at L2 adds", () => expect(add(2, 2)).toBe(4));';
  // The same imports written differently, another declaring a taken name, a new one and the old test again.
  await add(
    [
      'import dayjs from "../src";',
      "const {add} = require('../src/math.js')",
      "const dayjs = require('dayjs');",
      "import utc from '../src/plugin/utc'",
      old,
      mine,
    ].join("\n"),
  );
  const after = read();
  assert.equal(
    after,
    `import dayjs from '../src'\r\nconst { add } = require("../src/math.js");\r\nimport utc from '../src/plugin/utc'\r\n\r\n${old}\r\n\r\n${mine}\r\n`,
  );
  // Sent again under its name, the writer's own test is replaced, not doubled.
  await add(mine.replace("toBe(4)", "toEqual(4)"));
  assert.equal(read().match(/graveyard: new at L2/g)?.length, 1);
  assert.match(read(), /toEqual\(4\)/);
  // Another test is added beside it.
  await add('test("graveyard: third at L3 x", () => {});');
  assert.equal(read().match(/graveyard: /g)?.length, 3);
  assert.ok(read().includes(old));
  await assert.rejects(async () => add(old), /already has a test named/);
  await assert.rejects(async () => add("  "), /code is empty/);
});

test("a new graveyard file starts with the existing test file's imports", async (t) => {
  const { read, tool } = await setup(t);
  await tool()('test("graveyard: a at L1 b", () => {});');
  assert.equal(read(), "require('../src/math.js');\n\ntest(\"graveyard: a at L1 b\", () => {});\n");
  const existing = "import MockDate from 'mockdate'\nimport dayjs from '../../src'\n\ndayjs.extend(x)\n";
  assert.equal(
    newGraveyard(existing, "test/plugin/a.test.js", "test/a.graveyard.test.js"),
    "import MockDate from 'mockdate'\nimport dayjs from '../src'\n",
  );
});

test("a dropped test is put back with its import, and parsing is checked", async (t) => {
  const { dir } = await setup(t);
  const before = `const { add } = require("../src/math.js");\n${old}\n`;
  const { code, dropped } = putBack(before, 'test("graveyard: n at L1 y", () => {});\n');
  assert.deepEqual(dropped, ["graveyard: old at L1 keeps its sum"]);
  assert.match(code, /^const \{ add \} = require/);
  assert.ok(code.endsWith(`${old}\n`));
  assert.equal(putBack(before, before).code, before);
  const scratch = path.join(dir, "scratch");
  assert.equal(await parses(code, scratch, false), true);
  assert.equal(await parses("import a from 'b'\ntest('x', () => a)\n", scratch, false), true);
  assert.equal(await parses("const a = (\n", scratch, false), false);
});

test("a writer that rewrites the file without an earlier test still gets its test verified", async (t) => {
  const { dir, targetDir, file, read } = await setup(t);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${old}\n`);
  await git(targetDir, ["add", "."]);
  await git(targetDir, ["commit", "--quiet", "-m", "an earlier night"]);
  // Merged since, so the unit was scanned with it.
  await git(targetDir, ["update-ref", "refs/remotes/origin/dev", "HEAD"]);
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
  // The stand-in writes the whole file, without the test that was in it.
  const script = path.join(import.meta.dirname, "fixtures", "fake-tirion.cjs");
  const job = killMutantJob({
    runMutant: async () => "Killed",
    triageModel: triageModel(),
    tirion: { command: process.execPath, commandArgs: [script, "ok"] },
  });
  const result = await job(queue.list()[0]!, context);

  assert.equal(result?.verdict, "killed");
  assert.equal(result?.testName, testName);
  assert.ok(read().includes(testName));
  assert.ok(read().includes(old));
  assert.equal(await git(targetDir, ["show", `HEAD:${graveyardFile}`]), read());
  assert.match(readFileSync(path.join(nightDir, "night-shift.log"), "utf8"), /put back 1 earlier test\(s\) the writer dropped/);
});
