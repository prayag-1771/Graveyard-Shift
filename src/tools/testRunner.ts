// Runs a unit's test command in the target.
import { runCommand } from "./exec.ts";

const OUTPUT_CHARS = 4000;

export interface TestRun {
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** The last 4000 characters of stdout and stderr. */
  output: string;
}

export interface TestOptions {
  cwd: string;
  /** target.testCommand, with a "{tests}" placeholder. */
  testCommand: string;
  tests: string[];
  timeoutMs: number;
  env?: Record<string, string>;
}

/** Splits the command into arguments ("..." and '...' group words) and puts the tests at {tests}. */
export function buildTestCommand(testCommand: string, tests: string[], placeholder = "{tests}"): string[] {
  const words = testCommand.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? [];
  return words.flatMap((word) => {
    const bare = word.replace(/"([^"]*)"|'([^']*)'/g, "$1$2");
    return bare === placeholder ? tests : [bare.replace(placeholder, () => tests.join(" "))];
  });
}

export async function runTests(options: TestOptions): Promise<TestRun> {
  const [command, ...args] = buildTestCommand(options.testCommand, options.tests);
  if (command === undefined) throw new Error("The test command is empty");
  const result = await runCommand(command, args, {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    env: options.env,
    maxOutputChars: OUTPUT_CHARS,
  });
  return {
    passed: result.exitCode === 0 && !result.timedOut,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    output: result.output,
  };
}

export interface EnvRuns {
  passed: boolean;
  passedRuns: number;
  totalRuns: number;
  runs: (TestRun & { env: Record<string, string> })[];
}

/** Runs the tests once under each environment in target.verifyEnv, one after the other. */
export async function runUnderEnvs(options: TestOptions, verifyEnv: Record<string, string>[]): Promise<EnvRuns> {
  const runs: EnvRuns["runs"] = [];
  for (const env of verifyEnv) {
    runs.push({ ...(await runTests({ ...options, env: { ...options.env, ...env } })), env });
  }
  const passedRuns = runs.filter((run) => run.passed).length;
  return { passed: runs.length > 0 && passedRuns === runs.length, passedRuns, totalRuns: runs.length, runs };
}
