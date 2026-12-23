// Runs probe cases on the original code and on the mutant, and compares them. SPEC.md section 17.
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { UnitConfig } from "../config.ts";
import { pythonProbe } from "../engines/mutmut.ts";
import { readJson, writeJson } from "../night.ts";
import { excludeFromGit } from "./git.ts";
import { applyMutant, restoreMutant } from "./mutantPatch.ts";
import type { Mutant } from "./stryker.ts";
import { runTests } from "./testRunner.ts";

const FOLDER = ".graveyard-probe";
const ERROR_CHARS = 1500;

export interface ProbeCase {
  name: string;
  /** A JavaScript expression. */
  code: string;
}

export interface Witness {
  case: string;
  original: unknown;
  mutant: unknown;
}

/** What witness search found for a mutant tonight; `cases` were run on both versions. */
export interface Evidence {
  witness?: Witness;
  cases?: number;
}

/**
 * The fixed serializer: a JSON value that keeps apart what JSON would merge. Its source is also
 * written into the probe file, so it refers to nothing outside itself and uses no new syntax.
 */
export function encode(value: any, seen: unknown[] = []): unknown {
  if (value === undefined) return { $: "undefined" };
  if (typeof value === "number") {
    if (Object.is(value, -0)) return { $: "-0" };
    return Number.isFinite(value) ? value : { $: String(value) };
  }
  if (typeof value === "bigint") return { $: "bigint", value: String(value) };
  if (typeof value === "symbol") return { $: "symbol", value: String(value) };
  if (typeof value === "function") return { $: "function" };
  if (value === null || typeof value !== "object") return value;
  if (seen.indexOf(value) >= 0 || seen.length > 20) return { $: "cycle" };
  const inside = seen.concat([value]);
  const inner = (item: unknown) => encode(item, inside);
  // By tag, not instanceof: a test runner can have its own globals.
  const type = Object.prototype.toString.call(value);
  if (type === "[object Date]") {
    return { $: "Date", value: isNaN(value.getTime()) ? "Invalid" : value.toISOString() };
  }
  if (type === "[object RegExp]") return { $: "RegExp", value: String(value) };
  if (type === "[object Error]") return { $: "Error", name: value.name, message: value.message };
  if (type === "[object Map]") {
    return { $: "Map", entries: Array.from(value as Map<unknown, unknown>, (e) => [inner(e[0]), inner(e[1])]) };
  }
  if (type === "[object Set]") return { $: "Set", values: Array.from(value as Set<unknown>, inner) };
  if (Array.isArray(value)) return Array.from(value, inner);
  if (typeof value.toJSON === "function") return inner(value.toJSON());
  return Object.keys(value).reduce((out: Record<string, unknown>, key) => {
    out[key] = inner(value[key]);
    return out;
  }, {});
}

/** The probe sits one folder below the existing test file, whose relative paths it was given. */
const deeper = (code: string) =>
  code.replace(/(\bfrom\s*|\brequire\s*\(\s*|\bimport\s*(?:\(\s*)?)(['"`])(\.\.?\/)/g, "$1$2../$3");

/** Results are saved after every case, so a crash shows which case it was. */
function probeFile(imports: string[], cases: ProbeCase[], timeoutMs: number): string {
  const runs = cases.map(
    ({ code }) => `  try {
    result = __encode((${deeper(code)}
    ));
  } catch (error) {
    result = { threw: String((error && error.name) || typeof error), message: String((error && error.message) || error) };
  }
  save(result);`,
  );
  return `${imports.map(deeper).join("\n")}
const __encode = ${encode.toString()};
const __run = () => {
  const results = [];
  const write = () => require("fs").writeFileSync(process.env.GRAVEYARD_PROBE_OUT, JSON.stringify(results));
  const save = (value) => { results.push(value); write(); };
  let result;
  write();
${runs.join("\n")}
};
if (typeof test === "function") test("graveyard probe", __run, ${timeoutMs});
else __run();
`;
}

function readResults(file: string): unknown[] | undefined {
  try {
    return readJson<unknown[]>(file);
  } catch {
    return undefined; // Torn by the end of the process.
  }
}

export interface ProbeRequest {
  targetDir: string;
  nightDir: string;
  unit: UnitConfig;
  mutant: Mutant;
  key: string;
  testCommand: string;
  /** The first of target.verifyEnv. */
  env: Record<string, string>;
  timeoutMs: number;
  imports: string[];
  cases: ProbeCase[];
  /** Which worker's worktree targetDir is. */
  worker?: number;
}

export type ProbeOutcome = { error: string } | { results: unknown[]; witness?: Witness };

export async function runProbe(request: ProbeRequest): Promise<ProbeOutcome> {
  const { targetDir, nightDir, unit, mutant, key, cases, timeoutMs } = request;
  const hash = createHash("sha256").update(key).digest("hex");
  const testDir = path.posix.dirname(unit.tests[0]!.replaceAll("\\", "/"));
  const python = unit.source.endsWith(".py");
  const test = `${testDir}/${FOLDER}/${python ? `test_${hash.slice(0, 32)}.py` : `${hash}.test.js`}`;
  const testPath = path.join(targetDir, test);
  const out = path.resolve(nightDir, "probe", `${hash}.json`);
  await excludeFromGit(targetDir, `${FOLDER}/`);
  mkdirSync(path.dirname(testPath), { recursive: true });
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(testPath, python ? pythonProbe(request.imports, cases) : probeFile(request.imports, cases, timeoutMs));
  // Python takes a cached .pyc for a source of the same size and second: a mutant would not be seen.
  const fresh: Record<string, string> = python ? { PYTHONDONTWRITEBYTECODE: "1", PYTHONPYCACHEPREFIX: `${out}.pycache` } : {};

  const run = async () => {
    rmSync(out, { force: true });
    const env = { ...request.env, ...fresh, GRAVEYARD_PROBE_OUT: out };
    const done = await runTests({ cwd: targetDir, testCommand: request.testCommand, tests: [test], env, timeoutMs });
    return { ...done, results: readResults(out) };
  };
  const failure = (which: string, done: Awaited<ReturnType<typeof run>>) => ({
    error: done.timedOut
      ? `the probe did not finish within ${timeoutMs} ms on the ${which} code`
      : `the probe failed on the ${which} code:\n${done.output.slice(-ERROR_CHARS)}`,
  });

  try {
    const original = await run();
    const results = original.results;
    if (!original.passed || results?.length !== cases.length) return failure("original", original);

    await applyMutant(targetDir, nightDir, mutant, key, request.worker);
    let mutated: Awaited<ReturnType<typeof run>>;
    try {
      mutated = await run();
    } finally {
      await restoreMutant(targetDir, nightDir, request.worker);
    }
    if (mutated.timedOut) return failure("mutated", mutated);

    // A case the mutant never finished is a difference too.
    const broken = { threw: "ProbeFailed", message: mutated.output.slice(-ERROR_CHARS) };
    const other = (i: number) => (i < (mutated.results?.length ?? 0) ? mutated.results![i] : broken);
    const index = results.findIndex((result, i) => !isDeepStrictEqual(result, other(i)));
    if (index < 0) return { results };
    return { results, witness: { case: cases[index]!.code, original: results[index], mutant: other(index) } };
  } finally {
    rmSync(testPath, { force: true });
    rmSync(out, { force: true });
  }
}

const evidenceFile = (nightDir: string, key: string) =>
  path.join(nightDir, "witness", `${createHash("sha256").update(key).digest("hex")}.json`);

export function readEvidence(nightDir: string, key: string): Evidence {
  return readJson<Evidence>(evidenceFile(nightDir, key)) ?? {};
}

/** Without evidence the file is removed, so nothing an earlier attempt found is claimed. */
export function writeEvidence(nightDir: string, key: string, evidence?: Evidence): void {
  const file = evidenceFile(nightDir, key);
  if (!evidence) return rmSync(file, { force: true });
  mkdirSync(path.dirname(file), { recursive: true });
  writeJson(file, evidence);
}
