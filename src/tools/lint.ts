// The target's own linter, run on a graveyard file. SPEC.md section 7, verify step 1b.
import { runCommand } from "./exec.ts";
import { buildTestCommand } from "./testRunner.ts";

const REASON_CHARS = 600;

export interface LintRun {
  passed: boolean;
  /** The first 600 characters of the output, or how the command ended when it said nothing. */
  output: string;
}

/** `command` holds "{files}"; it is split and run as the test command is. */
export async function runLint(cwd: string, command: string, file: string, timeoutMs: number): Promise<LintRun> {
  const [program, ...args] = buildTestCommand(command, [file], "{files}");
  if (program === undefined) throw new Error("The lint command is empty");
  const result = await runCommand(program, args, { cwd, timeoutMs });
  const output = result.output.trim().slice(0, REASON_CHARS);
  const ended = result.timedOut ? `timed out after ${timeoutMs} ms` : `exit code ${result.exitCode}`;
  return { passed: result.exitCode === 0 && !result.timedOut, output: output || ended };
}
