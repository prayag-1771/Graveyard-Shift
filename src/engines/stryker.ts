// Runs Stryker in the target and reads its JSON report.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runCommand } from "../tools/exec.ts";
import {
  commandLine,
  installStep,
  OwnTestsFailError,
  patchMutant,
  summarize,
  type MutationEngine,
  type Mutant,
  type MutantStatus,
  type Position,
  type Score,
} from "./engine.ts";

export { commandLine, mutantKey, summarize, survivors } from "./engine.ts";
export type { Mutant, MutantStatus, Position, Score } from "./engine.ts";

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

/**
 * The mutant's location as a `--mutate` range. In a range Stryker counts lines from 1 but
 * columns from 0, while the report counts both from 1.
 */
export function mutateRange(mutant: Mutant): string {
  const { start, end } = mutant.location;
  return `${mutant.file}:${start.line}:${start.column - 1}-${end.line}:${end.column - 1}`;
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
    // Stryker's command runner runs the command through a shell.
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

/** The first failing test a test runner names: Jest, node:test or Vitest, pytest, then Mocha. */
export function firstFailingTest(output: string): string {
  const text = output.replace(/\x1b\[[\d;]*m/g, "").replaceAll("\r", "");
  const patterns = [/^\s*● (?!Console$)(.+?)\s*$/m, /^\s*[✖✕×] (.+?)(?: \([\d.]+ ?m?s\))?\s*$/m, /^FAILED (\S+)/m, /^\s*1\) (.+?)\s*$/m];
  for (const pattern of patterns) {
    const found = pattern.exec(text)?.[1];
    if (found) return found;
  }
  return "(the output names none)";
}

async function execute(options: StrykerRunOptions, wholeUnit = false): Promise<Mutant[]> {
  const bin =
    options.strykerBin ?? path.join(options.targetDir, "node_modules", "@stryker-mutator", "core", "bin", "stryker.js");
  if (!existsSync(bin)) throw new Error(`Stryker is not installed: ${bin} does not exist`);
  // An old report must not be mistaken for this run's.
  rmSync(options.reportPath, { force: true });
  const result = await runCommand(process.execPath, [path.resolve(bin), "run", path.resolve(options.configPath)], {
    cwd: options.targetDir,
    timeoutMs: options.runTimeoutMs,
  }).finally(() => removeSandboxes(options.targetDir));
  if (result.timedOut) throw new Error(`Stryker timed out after ${options.runTimeoutMs} ms`);
  if (result.exitCode !== 0 || !existsSync(options.reportPath)) {
    if (wholeUnit && result.output.includes("There were failed tests in the initial test run")) {
      throw new OwnTestsFailError(firstFailingTest(result.output));
    }
    throw new Error(`Stryker failed (exit ${result.exitCode}):\n${result.output.slice(-4000)}`);
  }
  return parseReport(readFileSync(options.reportPath, "utf8"));
}

/** Mutates the whole unit source and tests each mutant with `tests`. */
export async function runUnit(
  options: StrykerRunOptions & { source: string; tests: string[] },
): Promise<{ mutants: Mutant[]; score: Score }> {
  writeStrykerConfig(options, toSlashes(options.source), options.tests);
  const mutants = await execute(options, true);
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

export const strykerEngine: MutationEngine = {
  name: "stryker",
  async prepare({ dir }) {
    if (!existsSync(path.join(dir, "node_modules", "@stryker-mutator", "core"))) {
      await installStep(dir, "npm", ["install", "--no-save", "@stryker-mutator/core"]);
    }
    rmSync(path.join(dir, ".stryker-tmp"), { recursive: true, force: true });
  },
  runUnit({ dir, config }, unit, { bin, ...opts }) {
    return runUnit({ ...opts, targetDir: dir, testCommand: config.testCommand, source: unit.source, strykerBin: bin });
  },
  runOne({ dir, config }, _unit, mutant, testFile, { bin, ...opts }) {
    const run = { ...opts, targetDir: dir, testCommand: config.testCommand, strykerBin: bin };
    return runSingleMutant({ ...run, mutant, graveyardFile: testFile });
  },
  applyMutant: ({ dir }, mutant) => patchMutant(dir, mutant),
};
