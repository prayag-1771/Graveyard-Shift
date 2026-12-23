// The Omega agent that writes a test into the graveyard file. See SPEC.md section 10.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  agent,
  OmegaRuntime,
  ToolRegistry,
  type ModelProvider,
  type OmegaSpendBudgetPolicy,
  type ToolDefinition,
  type TraceSink,
} from "@future-agi/omega-core";
import { newGraveyard, newTests, withTests, type Added } from "../tools/graveyardFile.ts";
import { runTests } from "../tools/testRunner.ts";
import { registryOf } from "./models.ts";

const MAX_TURNS = 12;
const MAX_READ_CHARS = 100_000;
const TEST_TIMEOUT_MS = 5 * 60_000;

/** What a writer is given; the Tirion writer takes the same. */
export interface WriteRequest {
  task: string;
  targetDir: string;
  /** Relative to the target, with forward slashes. */
  graveyardFile: string;
  testCommand: string;
  /** The unit's existing test file; a new graveyard file takes its imports. */
  existingTestFile?: string;
}

/** The rules of SPEC.md section 10 that both writers are given. */
export const SCRATCH_RULES = `To run the mutated code, copy what you need to a folder in the system temp folder, outside the
repo, and delete it afterwards. Leave nothing in the repo but the graveyard file.
If you find that no test can catch this mutant, say why in your answer and add no test.`;

const INSTRUCTIONS = `You write one test that catches a planted bug. Use read_file to look at the code,
add_graveyard_test to add your test to the graveyard file and run_graveyard_test to check that it passes.
add_graveyard_test appends: send only your new test(...) block and the imports it needs, never the tests
that are already in the file. A new file gets the imports of the existing test file. To correct your own
test, call add_graveyard_test again with the same test name.
${SCRATCH_RULES}`;

const PYTHON_INSTRUCTIONS = `You write one test that catches a planted bug. Use read_file to look at the code,
add_graveyard_test to add your test to the graveyard file and run_graveyard_test to check that it passes.
add_graveyard_test appends: send only your new test function and the imports it needs, never the tests
that are already in the file. A new file gets the imports of the existing test file. To correct your own
test, call add_graveyard_test again with a function whose docstring is the same.
${SCRATCH_RULES}`;

/** The absolute path of `file`, which must lie inside `root` and outside its .git directory. */
export function insideTarget(root: string, file: string): string {
  const check = (base: string, target: string) => {
    const relative = path.relative(base, target);
    const first = relative.split(path.sep)[0]!.toLowerCase();
    if (relative === "" || first === ".." || first === ".git" || path.isAbsolute(relative)) {
      throw new Error(`Not a file inside the target: ${file}`);
    }
  };
  const absolute = path.resolve(root, file);
  check(path.resolve(root), absolute);
  // A symlink must not lead out of the target.
  check(realpathSync(root), realpathSync(absolute));
  return absolute;
}

export function writerTools({ targetDir, graveyardFile, testCommand, existingTestFile }: WriteRequest): ToolDefinition[] {
  const file = path.resolve(targetDir, graveyardFile);
  const python = graveyardFile.endsWith(".py");
  /** The file as it was before this writer's first test; what it added since may be replaced by it. */
  let base: string | undefined;
  let added: Added[] = [];
  const readBase = () => {
    if (existsSync(file)) return readFileSync(file, "utf8");
    if (existingTestFile === undefined || !existsSync(path.resolve(targetDir, existingTestFile))) return "";
    const existing = readFileSync(path.resolve(targetDir, existingTestFile), "utf8");
    return newGraveyard(existing, existingTestFile, graveyardFile);
  };
  return [
    {
      name: "read_file",
      description: "Read a file of the project, by its path relative to the project root.",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: async (args) => readFileSync(insideTarget(targetDir, String(args.path)), "utf8").slice(0, MAX_READ_CHARS),
    },
    {
      name: "add_graveyard_test",
      description: `Append new ${python ? "test functions" : "test(...) blocks"} to ${graveyardFile}, the only file you may write.`,
      inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
      execute: async (args) => {
        if (typeof args.code !== "string" || args.code.trim() === "") throw new Error("code is empty");
        base ??= readBase();
        const next = newTests(base, args.code, python);
        // A test sent again, and anything without a test, gives way to what is sent now.
        added = added.filter((each) => each.names.length > 0 && !each.names.some((name) => next.names.includes(name)));
        added.push(next);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(`${file}.tmp`, withTests(base, added, python));
        renameSync(`${file}.tmp`, file);
        return `added to ${graveyardFile}`;
      },
    },
    {
      name: "run_graveyard_test",
      description: "Run only the graveyard file against the current code.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        const run = await runTests({ cwd: targetDir, testCommand, tests: [graveyardFile], timeoutMs: TEST_TIMEOUT_MS });
        return { passed: run.passed, output: run.output };
      },
    },
  ];
}

export async function omegaWriter(
  request: WriteRequest,
  model: ModelProvider,
  spendBudget: OmegaSpendBudgetPolicy,
  run: { trace?: TraceSink; sessionId?: string } = {},
): Promise<string> {
  const tools = new ToolRegistry();
  const definitions = writerTools(request);
  for (const tool of definitions) tools.register(tool);
  const writer = agent({
    id: "writer",
    name: "Test writer",
    instructions: request.graveyardFile.endsWith(".py") ? PYTHON_INSTRUCTIONS : INSTRUCTIONS,
    model: model.id,
    tools: definitions.map((tool) => tool.name),
  });
  // Streaming is off so that every call goes through generate(), where spend is counted.
  const runtime = new OmegaRuntime({
    providers: registryOf(model),
    tools,
    maxTurns: MAX_TURNS,
    spendBudget,
    streaming: "off",
    ...(run.trace && { trace: run.trace }),
    autoTracing: false,
  });
  const done = await runtime.run(writer.spec, { input: request.task, ...(run.sessionId && { sessionId: run.sessionId }) });
  return String(done.content ?? "");
}
