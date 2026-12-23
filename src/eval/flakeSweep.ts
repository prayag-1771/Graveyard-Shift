// Runs every graveyard test file many times, to find tests that only sometimes pass. SPEC.md section 23.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { LoadedConfig } from "../config.ts";
import { graveyardPath } from "../state/hashes.ts";
import { pyBlocks } from "../tools/pythonTests.ts";
import { graveyardBlocks } from "../tools/testLint.ts";
import { runTests } from "../tools/testRunner.ts";
import { scratchWorktree } from "../workers.ts";

export const SWEEP_RUNS = 10;
const TEST_TIMEOUT_MS = 5 * 60_000;
/** How Jest, node:test and TAP mark a test that failed. */
const FAILED_LINE = /[●✕✖×]|^\s*not ok\b/;

export interface FlakyTest {
  file: string;
  /** Null when the output does not say which test of the file failed. */
  test: string | null;
  env: Record<string, string>;
  failures: number;
  runs: number;
}

export interface FlakeResult {
  files: string[];
  flaky: FlakyTest[];
}

export function failedTests(code: string, output: string): (string | null)[] {
  const lines = output
    .split(/\r?\n/)
    .filter((line) => FAILED_LINE.test(line))
    .map((line) => line.replace(/\s*\([\d.]+\s*m?s\)\s*$/, "").trimEnd());
  const python = pyBlocks(code);
  if (python.length > 0) {
    const hit = python.filter((block) => new RegExp(`::${block.fn}\\b`).test(output));
    return hit.length > 0 ? hit.map((block) => block.name) : [null];
  }
  const names = graveyardBlocks(code).map((block) => block.name.replace(/\\(.)/g, "$1"));
  const failed = names.filter((name) => lines.some((line) => line.endsWith(name)));
  return failed.length > 0 ? failed : [null];
}

export interface SweepOptions {
  config: LoadedConfig;
  /** The night branch, or whatever commit holds the tests to run. */
  ref: string;
  runs?: number;
  signal?: AbortSignal;
}

/** Runs in a worktree of its own, so that a night using the target is not disturbed. */
export async function sweepFlaky({ config, ref, runs = SWEEP_RUNS, signal }: SweepOptions): Promise<FlakeResult> {
  const { target, units } = config;
  const worktree = await scratchWorktree(path.resolve(config.rootDir, target.dir), "eval", ref);
  try {
    const files = units
      .map((unit) => graveyardPath(target.graveyardFile, unit))
      .filter((file) => existsSync(path.join(worktree.dir, file)));
    const flaky: FlakyTest[] = [];
    for (const file of files) {
      const code = readFileSync(path.join(worktree.dir, file), "utf8");
      for (const env of target.verifyEnv) {
        const failures = new Map<string | null, number>();
        for (let run = 0; run < runs; run++) {
          const options = { cwd: worktree.dir, testCommand: target.testCommand, tests: [file], env };
          const done = await runTests({ ...options, timeoutMs: TEST_TIMEOUT_MS });
          // A run that Ctrl+C ended says nothing about the test.
          signal?.throwIfAborted();
          if (done.passed) continue;
          for (const test of failedTests(code, done.output)) failures.set(test, (failures.get(test) ?? 0) + 1);
        }
        for (const [test, count] of failures) flaky.push({ file, test, env, failures: count, runs });
      }
    }
    return { files, flaky };
  } finally {
    await worktree.remove();
  }
}
