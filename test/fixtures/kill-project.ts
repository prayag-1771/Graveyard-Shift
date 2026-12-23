// A temporary project with a small git target, for kill-mutant tests.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { functionModel, scriptedModel, type ScriptedModel } from "@future-agi/omega-core/testing";
import { git } from "../../src/tools/git.ts";
import type { Mutant } from "../../src/tools/stryker.ts";
import { makeProject } from "./night-project.ts";
import { readFileSync } from "node:fs";

export const unit = { name: "math", source: "src/math.js", tests: ["test/math.test.js"] };
export const graveyardFile = "test/math.graveyard.test.js";

export const mutant: Mutant = {
  id: "1",
  file: unit.source,
  mutatorName: "ArithmeticOperator",
  replacement: "a - b",
  location: { start: { line: 1, column: 33 }, end: { line: 1, column: 38 } },
  status: "Survived",
};

export const testName = "graveyard: ArithmeticOperator at L1 add returns the sum";
export const goodTest = `const assert = require("node:assert");
const { add } = require("../src/math.js");
const test = (name, run) => run();
const expect = (actual) => ({ toBe: (expected) => assert.strictEqual(actual, expected) });
test("${testName}", () => expect(add(2, 3)).toBe(5));
`;

/** The file add_graveyard_test makes of goodTest: its imports, then the rest. */
export const addedTest = goodTest.replace("\nconst test", "\n\nconst test");
/** The same for a new file, which starts with the existing test file's imports. */
export const newFile = `require('../src/math.js');\n${addedTest}`;

export async function makeTarget(): Promise<string> {
  const dir = makeProject(["math"]);
  const configFile = path.join(dir, "graveyard.config.json");
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  config.target.testCommand = "node {tests}";
  config.writer = "omega";
  // Far enough from now that the night never wraps up during a test.
  const later = new Date(Date.now() + 12 * 60 * 60_000);
  config.until = `${String(later.getHours()).padStart(2, "0")}:00`;
  writeFileSync(configFile, JSON.stringify(config));

  const target = path.join(dir, "work", "target");
  mkdirSync(path.join(target, "src"), { recursive: true });
  mkdirSync(path.join(target, "test"));
  writeFileSync(path.join(target, unit.source), "exports.add = function add(a, b) { return a + b; };\n");
  writeFileSync(path.join(target, unit.tests[0]!), "require('../src/math.js');\n");
  await git(target, ["init", "--quiet", "--initial-branch=main"]);
  await git(target, ["config", "user.name", "Night Crew"]);
  await git(target, ["config", "user.email", "crew@example.invalid"]);
  await git(target, ["config", "core.autocrlf", "false"]);
  await git(target, ["add", "."]);
  await git(target, ["commit", "--quiet", "-m", "first"]);
  // What a clone has: the base branch as the fork holds it.
  await git(target, ["update-ref", "refs/remotes/origin/dev", "HEAD"]);
  return dir;
}

export const triageReply = (verdict: string) => ({
  content: JSON.stringify({ verdict, reason: `it is ${verdict}`, hint: "add two numbers" }),
  usage: { inputTokens: 1000, outputTokens: 100 },
});

export const triageModel = (verdict = "killable"): ScriptedModel =>
  scriptedModel({ id: "triage-model", turns: [triageReply(verdict)] });

const call = (name: string, args: Record<string, string>) => ({
  content: "",
  toolCalls: [{ id: `call-${name}`, name, arguments: args }],
});

export const writerModel = (code = goodTest): ScriptedModel =>
  scriptedModel({
    id: "writer-model",
    turns: [call("add_graveyard_test", { code }), call("run_graveyard_test", {}), "done"],
  });

/** A model for child processes: it notes each call in models.txt. */
export function countingModel(dir: string, id: string, replies: ReturnType<typeof triageReply | typeof call>[]) {
  let next = 0;
  return functionModel({
    id,
    respond: () => {
      appendFileSync(path.join(dir, "models.txt"), `${id}\n`);
      return replies[next++] ?? "done";
    },
  });
}
