// Runs Stryker in the target and reads its JSON report.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runCommand } from "./exec.ts";
import { buildTestCommand } from "./testRunner.ts";

export type MutantStatus =
  | "Killed"
  | "Survived"
  | "NoCoverage"
  | "Timeout"
  | "CompileError"
  | "RuntimeError"
  | "Ignored"
  | "Pending";

const STATUSES: readonly string[] = [
  "Killed",
  "Survived",
  "NoCoverage",
  "Timeout",
  "CompileError",
  "RuntimeError",
  "Ignored",
  "Pending",
] satisfies MutantStatus[];

/** Lines and columns both start at 1, as in the report. */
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

const toSlashes = (file: string) => file.replaceAll("\\", "/");

function isPosition(value: unknown): value is Position {
  const p = value as Position | undefined;
  return Number.isInteger(p?.line) && Number.isInteger(p?.column);
}

export function parseReport(text: string): Mutant[] {
  const report = JSON.parse(text) as { files?: Record<string, { mutants?: Record<string, any>[] }> };
  if (typeof report?.files !== "object" || report.files === null) {
    throw new Error("Not a Stryker report: it has no \"files\" object");
  }
  return Object.entries(report.files).flatMap(([file, entry]) => {
    if (!Array.isArray(entry?.mutants)) throw new Error(`Not a Stryker report: ${file} has no mutants array`);
    return entry.mutants.map((m, i): Mutant => {
      const { id, mutatorName, location, status } = m;
      if (typeof mutatorName !== "string" || !STATUSES.includes(status) || !isPosition(location?.start) || !isPosition(location?.end)) {
        throw new Error(`Not a Stryker report: ${file} mutant ${i} has a missing or invalid field`);
      }
      return {
        id: String(id),
        file: toSlashes(file),
        mutatorName,
        replacement: String(m.replacement ?? ""),
        location: { start: location.start, end: location.end },
        status: status as MutantStatus,
      };
    });
  });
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

/** The idempotency key of SPEC.md section 6. */
export function mutantKey(mutant: Mutant): string {
  const { start, end } = mutant.location;
  const hash = createHash("sha256").update(mutant.replacement).digest("hex").slice(0, 8);
  return `mutant:${mutant.file}:${start.line}:${start.column}-${end.line}:${end.column}:${mutant.mutatorName}:${hash}`;
}

/**
 * The mutant's location as a `--mutate` range. In a range Stryker counts lines from 1 but
 * columns from 0, while the report counts both from 1.
 */
export function mutateRange(mutant: Mutant): string {
  const { start, end } = mutant.location;
  return `${mutant.file}:${start.line}:${start.column - 1}-${end.line}:${end.column - 1}`;
}

/** Stryker's command runner runs the command through a shell, so unusual arguments are quoted. */
export function commandLine(testCommand: string, tests: string[]): string {
  return buildTestCommand(testCommand, tests)
    .map((word) => (/^[\w@./\\:=,+-]+$/.test(word) ? word : `"${word.replaceAll('"', '\\"')}"`))
    .join(" ");
}

export interface StrykerRunOptions {
  targetDir: string;
  /** Where to write the Stryker config. */
  configPath: string;
  /** Where Stryker writes its JSON report. */
  reportPath: string;
  /** target.testCommand, with a "{tests}" placeholder. */
  testCommand: string;
  concurrency: number;
  /** Stryker's per-mutant timeout. */
  mutantTimeoutMs: number;
  /** Limit for the whole Stryker run. */
  runTimeoutMs: number;
  /** Defaults to the Stryker installed in the target. */
  strykerBin?: string;
}

export function writeStrykerConfig(options: StrykerRunOptions, mutate: string, tests: string[]): void {
  const config = {
    testRunner: "command",
    commandRunner: { command: commandLine(options.testCommand, tests) },
    mutate: [mutate],
    coverageAnalysis: "off",
    concurrency: options.concurrency,
    timeoutMS: options.mutantTimeoutMs,
    reporters: ["json"],
    jsonReporter: { fileName: path.resolve(options.reportPath) },
  };
  mkdirSync(path.dirname(options.configPath), { recursive: true });
  writeFileSync(`${options.configPath}.tmp`, `${JSON.stringify(config, null, 2)}\n`);
  renameSync(`${options.configPath}.tmp`, options.configPath);
}

/** Stryker's copies of the project are large, and are left behind when it is stopped. */
function removeSandboxes(targetDir: string): void {
  try {
    rmSync(path.join(targetDir, ".stryker-tmp"), { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // A file still locked must not fail the job; the next run removes it.
  }
}

async function execute(options: StrykerRunOptions): Promise<Mutant[]> {
  const bin =
    options.strykerBin ?? path.join(options.targetDir, "node_modules", "@stryker-mutator", "core", "bin", "stryker.js");
  if (!existsSync(bin)) throw new Error(`Stryker is not installed: ${bin} does not exist`);
  // An old report must not be mistaken for this run's.
  rmSync(options.reportPath, { force: true });
  const result = await runCommand(process.execPath, [path.resolve(bin), "run", path.resolve(options.configPath)], {
    cwd: options.targetDir,
    timeoutMs: options.runTimeoutMs,
    maxOutputChars: 4000,
  }).finally(() => removeSandboxes(options.targetDir));
  if (result.timedOut) throw new Error(`Stryker timed out after ${options.runTimeoutMs} ms`);
  if (result.exitCode !== 0 || !existsSync(options.reportPath)) {
    throw new Error(`Stryker failed (exit ${result.exitCode}):\n${result.output}`);
  }
  return parseReport(readFileSync(options.reportPath, "utf8"));
}

/** Mutates the whole unit source and tests each mutant with `tests`. */
export async function runUnit(
  options: StrykerRunOptions & { source: string; tests: string[] },
): Promise<{ mutants: Mutant[]; score: Score }> {
  writeStrykerConfig(options, toSlashes(options.source), options.tests);
  const mutants = await execute(options);
  return { mutants, score: summarize(mutants) };
}

/**
 * Re-runs one mutant against the graveyard file only. Returns its status, or undefined when
 * the report has no mutant with the same mutator, replacement and location.
 */
export async function runSingleMutant(
  options: StrykerRunOptions & { mutant: Mutant; graveyardFile: string },
): Promise<MutantStatus | undefined> {
  const { mutant } = options;
  writeStrykerConfig(options, mutateRange(mutant), [toSlashes(options.graveyardFile)]);
  // The range can hold several mutants.
  const same = (a: Position, b: Position) => a.line === b.line && a.column === b.column;
  return (await execute(options)).find(
    (m) =>
      m.mutatorName === mutant.mutatorName &&
      m.replacement === mutant.replacement &&
      same(m.location.start, mutant.location.start) &&
      same(m.location.end, mutant.location.end),
  )?.status;
}
