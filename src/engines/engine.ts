// What the crew needs from a mutation engine, and what both engines share. SPEC.md section 24.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TargetConfig, UnitConfig } from "../config.ts";
import { runCommand } from "../tools/exec.ts";
import { buildTestCommand } from "../tools/testRunner.ts";

export type MutantStatus =
  | "Killed"
  | "Survived"
  | "NoCoverage"
  | "Timeout"
  | "CompileError"
  | "RuntimeError"
  | "Ignored"
  | "Pending";

/** Lines and columns both start at 1; an end column is exclusive. */
export interface Position {
  line: number;
  column: number;
}

export interface Mutant {
  id: string;
  /** Relative to the target, with forward slashes. */
  file: string;
  mutatorName: string;
  replacement: string;
  location: { start: Position; end: Position };
  status: MutantStatus;
  /** mutmut's name for it; Stryker's mutants have none. */
  name?: string;
}

export interface Score {
  /** Valid mutants: compile errors, runtime errors, ignored and pending ones are left out. */
  total: number;
  killed: number;
  timeout: number;
  survived: number;
  noCoverage: number;
  /** Percentage of valid mutants that were killed or timed out. */
  score: number;
}

/** The unit's tests fail on the original code, so no mutant can be judged and a retry cannot help. */
export class OwnTestsFailError extends Error {
  override name = "OwnTestsFailError";

  constructor(test: string) {
    super(`its own tests fail on this machine: ${test}`);
  }
}

export function summarize(mutants: Mutant[]): Score {
  const count = (status: MutantStatus) => mutants.filter((m) => m.status === status).length;
  const killed = count("Killed");
  const timeout = count("Timeout");
  const survived = count("Survived");
  const noCoverage = count("NoCoverage");
  const total = killed + timeout + survived + noCoverage;
  return { total, killed, timeout, survived, noCoverage, score: total === 0 ? 0 : (100 * (killed + timeout)) / total };
}

export function survivors(mutants: Mutant[]): Mutant[] {
  return mutants.filter((m) => m.status === "Survived" || m.status === "NoCoverage");
}

/** The idempotency key of SPEC.md section 6. For mutmut its mutant name is the location part. */
export function mutantKey(mutant: Mutant): string {
  const { start, end } = mutant.location;
  const hash = createHash("sha256").update(mutant.replacement).digest("hex").slice(0, 8);
  const where = mutant.name ?? `${start.line}:${start.column}-${end.line}:${end.column}`;
  return `mutant:${mutant.file}:${where}:${mutant.mutatorName}:${hash}`;
}

/** The test command for these files as one line, unusual arguments quoted. */
export function commandLine(testCommand: string, tests: string[]): string {
  return buildTestCommand(testCommand, tests)
    .map((word) => (/^[\w@./\\:=,+-]+$/.test(word) ? word : `"${word.replaceAll('"', '\\"')}"`))
    .join(" ");
}

export function patchedSource(source: string, { location, replacement }: Mutant): string {
  const starts = [source.startsWith("\uFEFF") ? 1 : 0];
  for (let at = source.indexOf("\n"); at >= 0; at = source.indexOf("\n", at + 1)) starts.push(at + 1);
  const offset = ({ line, column }: Position) => {
    const start = starts[line - 1];
    if (start === undefined) throw new Error(`The mutant's line ${line} is not in the file`);
    return start + column - 1;
  };
  return source.slice(0, offset(location.start)) + replacement + source.slice(offset(location.end));
}

/** Writes the mutant into the source file. The caller journals it first and restores it after. */
export async function patchMutant(targetDir: string, mutant: Mutant): Promise<void> {
  const file = path.join(targetDir, mutant.file);
  writeFileSync(file, patchedSource(readFileSync(file, "utf8"), mutant));
}

const INSTALL_TIMEOUT_MS = 15 * 60_000;

/** Runs an install step in the target; it must succeed. */
export async function installStep(cwd: string, command: string, args: string[]): Promise<void> {
  const result = await runCommand(command, args, { cwd, timeoutMs: INSTALL_TIMEOUT_MS, maxOutputChars: 4000 });
  if (result.timedOut || result.exitCode !== 0) {
    const how = result.timedOut ? "timed out" : `exit ${result.exitCode}`;
    throw new Error(`${command} ${args.join(" ")} failed (${how}):\n${result.output}`);
  }
}

export interface EngineTarget {
  /** The clone, or a worker's worktree of it. */
  dir: string;
  config: TargetConfig;
}

export interface RunOptions {
  /** Where the engine may write its settings. */
  configPath: string;
  /** Where the report of this run goes. */
  reportPath: string;
  concurrency: number;
  mutantTimeoutMs: number;
  runTimeoutMs: number;
  /** A node script that stands in for the engine; defaults to the installed one. */
  bin?: string;
}

export interface UnitReport {
  mutants: Mutant[];
  score: Score;
}

export interface MutationEngine {
  name: "stryker" | "mutmut";
  /** Installs the engine in the target. */
  prepare(target: EngineTarget): Promise<void>;
  /** All mutants of one unit, each tested with `opts.tests`. */
  runUnit(target: EngineTarget, unit: UnitConfig, opts: RunOptions & { tests: string[] }): Promise<UnitReport>;
  /** One mutant with only `testFile`; undefined when the engine no longer has such a mutant. */
  runOne(
    target: EngineTarget,
    unit: UnitConfig,
    mutant: Mutant,
    testFile: string,
    opts: RunOptions,
  ): Promise<MutantStatus | undefined>;
  /** For witness search. */
  applyMutant(target: EngineTarget, mutant: Mutant): Promise<void>;
}
