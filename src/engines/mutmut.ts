// mutmut (version 3) for Python targets with pytest. SPEC.md section 24.
// mutmut takes its settings from a file in the project, so it runs in a throwaway copy of the
// target: the clone and its worktrees are never changed, also when the process is killed.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runCommand } from "../tools/exec.ts";
import { excludeFromGit } from "../tools/git.ts";
import {
  installStep,
  patchMutant,
  summarize,
  type EngineTarget,
  type Mutant,
  type MutantStatus,
  type MutationEngine,
  type RunOptions,
} from "./engine.ts";

/** What running Python and mutmut leaves in a target; never anyone's change to it. */
const SCRATCH = ["mutants/", "__pycache__/", ".pytest_cache/", ".mutmut-cache"];
/** Not copied: none of it is needed, and some of it is large. */
const NOT_COPIED = new Set([
  ...[".git", "node_modules", "mutants", "__pycache__", ".pytest_cache", ".mutmut-cache"],
  ...[".venv", "venv", ".graveyard-probe", ".stryker-tmp"],
]);

const STATUSES: Record<string, MutantStatus> = {
  killed: "Killed",
  survived: "Survived",
  "no tests": "NoCoverage",
  timeout: "Timeout",
  // Slower than usual: not proof of a kill.
  suspicious: "Survived",
  segfault: "RuntimeError",
  "caught by type check": "CompileError",
  skipped: "Ignored",
  "not checked": "Pending",
  "check was interrupted by user": "Pending",
};

/** The lines of `mutmut results --all true`: "<mutant name>: <status>". */
export function parseResults(text: string): { name: string; status: MutantStatus }[] {
  return [...text.matchAll(/^\s*(\S+__mutmut_\d+):[ \t]*(.+?)[ \t\r]*$/gm)].map((match) => {
    const status = STATUSES[match[2]!];
    if (!status) throw new Error(`mutmut reports an unknown status "${match[2]}" for ${match[1]}`);
    return { name: match[1]!, status };
  });
}

const indentOf = (line: string) => line.length - line.trimStart().length;

/** Where the mutated function starts, so that equal lines of another function are not taken. */
function searchFrom(lines: string[], name: string): number {
  const method = /ǁ([^ǁ.]+)ǁ(\w+?)__mutmut_\d+$/.exec(name);
  const fn = method?.[2] ?? /(?:^|\.)x_(\w+?)__mutmut_\d+$/.exec(name)?.[1];
  const after = (from: number, pattern: RegExp) => {
    const found = lines.findIndex((line, i) => i >= from && pattern.test(line));
    return found < 0 ? from : found;
  };
  const start = method ? after(0, new RegExp(`^\\s*class ${method[1]}\\b`)) : 0;
  return fn ? after(start, new RegExp(`^${method ? "\\s+" : ""}(?:async )?def ${fn}\\b`)) : 0;
}

/**
 * Maps `mutmut show`, a diff of the mutated function alone, onto the source file: the location
 * covers the changed lines whole, and the replacement is what stands there instead.
 */
export function mutantFromDiff(source: string, file: string, name: string, diff: string): Omit<Mutant, "status"> {
  const rows = diff.split(/\r?\n/);
  const old: string[] = [];
  const added: string[] = [];
  let first: number | undefined;
  let last = 0;
  let inHunk = false;
  for (const row of rows) {
    if (row.startsWith("@@")) inHunk = true;
    else if (!inHunk) continue;
    else if (row.startsWith("-")) {
      first ??= old.length;
      old.push(row.slice(1));
      last = old.length;
    } else if (row.startsWith("+")) {
      first ??= old.length;
      last = Math.max(last, old.length);
      added.push(row.slice(1));
    } else if (row.startsWith(" ")) {
      // A kept line between two changes is part of what is put in its place.
      if (first !== undefined) added.push(row.slice(1));
      old.push(row.slice(1));
    }
  }
  const unmapped = new Error(`mutmut's diff of ${name} does not match ${file}`);
  if (first === undefined || old.length === 0) throw unmapped;
  // Kept lines after the last change are not part of the replacement.
  const lastAdded = rows.findLastIndex((row) => row.startsWith("+"));
  const lastRemoved = rows.findLastIndex((row) => row.startsWith("-"));
  const trailing = rows.slice(Math.max(lastAdded, lastRemoved) + 1).filter((row) => row.startsWith(" ")).length;
  const insert = added.slice(0, Math.max(0, added.length - trailing));

  const lines = source.split(/\r?\n/);
  const matches = (at: number) => old.every((line, k) => lines[at + k]?.trim() === line.trim());
  const from = searchFrom(lines, name);
  const at = lines.findIndex((_, i) => i >= from && matches(i));
  if (at < 0) throw unmapped;
  // The diff of a method is dedented.
  const anchor = old.findIndex((line) => line.trim() !== "");
  const shift = indentOf(lines[at + anchor]!) - indentOf(old[anchor]!);
  const indented = insert.map((line) => (line === "" ? line : " ".repeat(Math.max(0, shift)) + line));
  const start = { line: at + first + 1, column: 1 };
  const removed = last > first;
  const end = removed ? { line: at + last, column: lines[at + last - 1]!.length + 1 } : start;
  const replacement = indented.join("\n") + (removed || indented.length === 0 ? "" : "\n");
  return { id: name, name, file, mutatorName: "Mutmut", replacement, location: { start, end } };
}

/** The interpreter the test command uses, or "python". */
export function pythonOf(testCommand: string): string {
  const word = /^\s*(?:"([^"]*)"|(\S+))/.exec(testCommand);
  const program = word?.[1] ?? word?.[2] ?? "";
  return /(?:^|[\\/])python[\d.]*(?:\.exe)?$/i.test(program) ? program : "python";
}

/** The settings for one source file, under the names mutmut 3.10 reads. */
export function mutmutSettings(source: string, tests: string[]): string {
  const top = source.includes("/") ? `${source.split("/")[0]}/` : source;
  const list = (values: string[]) => values.map((value) => `\n    ${value}`).join("");
  const copied = [top, ...new Set(tests.map((test) => (test.includes("/") ? `${test.split("/")[0]}/` : test)))];
  return [
    "[mutmut]",
    `source_paths=${list([top])}`,
    `only_mutate=${list([source])}`,
    `pytest_add_cli_args_test_selection=${list(tests)}`,
    `also_copy=${list(copied)}`,
    "",
  ].join("\n");
}

function copyTarget(targetDir: string, work: string, settings: string): void {
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  cpSync(targetDir, work, { recursive: true, filter: (from) => !NOT_COPIED.has(path.basename(from)) });
  writeFileSync(path.join(work, "setup.cfg"), settings);
  // Settings of the project's own would win over setup.cfg.
  const project = path.join(work, "pyproject.toml");
  if (existsSync(project)) {
    const text = readFileSync(project, "utf8");
    writeFileSync(project, text.replace(/^\[tool\.mutmut\][\s\S]*?(?=^\[|(?![\s\S]))/m, ""));
  }
}

async function withMutmut<T>(
  target: EngineTarget,
  settings: string,
  opts: RunOptions,
  use: (mutmut: (...args: string[]) => Promise<string>, work: string) => Promise<T>,
): Promise<T> {
  const work = path.resolve(`${opts.configPath}.work`);
  const python = pythonOf(target.config.testCommand);
  // A relative interpreter, such as one in .venv, is the target's.
  const program = /[\\/]/.test(python) ? path.resolve(target.dir, python) : python;
  const [command, prefix] = opts.bin ? [process.execPath, [path.resolve(opts.bin)]] : [program, ["-m", "mutmut"]];
  try {
    copyTarget(target.dir, work, settings);
    return await use(async (...args) => {
      const result = await runCommand(command, [...prefix, ...args], {
        cwd: work,
        timeoutMs: opts.runTimeoutMs,
        env: { PYTHONIOENCODING: "utf-8" },
      });
      if (result.timedOut) throw new Error(`mutmut timed out after ${opts.runTimeoutMs} ms`);
      if (result.exitCode !== 0) throw new Error(`mutmut failed (exit ${result.exitCode}):\n${result.output.slice(-4000)}`);
      return result.stdout;
    }, work);
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

export const excludeScratch = async (dir: string) => {
  for (const pattern of SCRATCH) await excludeFromGit(dir, pattern);
};

export const mutmutEngine: MutationEngine = {
  name: "mutmut",
  async prepare({ dir, config }) {
    await excludeScratch(dir);
    const python = pythonOf(config.testCommand);
    // An older release does not read these settings.
    const check = "from importlib.metadata import version; exit(tuple(map(int, version('mutmut').split('.')[:2])) < (3, 10))";
    const found = await runCommand(python, ["-c", check], { cwd: dir, timeoutMs: 60_000 });
    if (found.exitCode !== 0) await installStep(dir, python, ["-m", "pip", "install", "mutmut>=3.10,<4"]);
  },

  async runUnit(target, unit, opts) {
    rmSync(opts.reportPath, { force: true });
    const settings = mutmutSettings(unit.source, opts.tests);
    const mutants = await withMutmut(target, settings, opts, async (mutmut) => {
      await mutmut("run", "--max-children", String(opts.concurrency));
      const results = parseResults(await mutmut("results", "--all", "true"));
      const source = readFileSync(path.join(target.dir, unit.source), "utf8");
      const found: Mutant[] = [];
      for (const { name, status } of results) {
        // Only survivors are worked on, so only they are looked up; the rest just count.
        const survived = status === "Survived" || status === "NoCoverage";
        const nowhere = { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } };
        const shown = survived
          ? mutantFromDiff(source, unit.source, name, await mutmut("show", name))
          : { id: name, name, file: unit.source, mutatorName: "Mutmut", replacement: "", location: nowhere };
        found.push({ ...shown, status });
      }
      return found;
    });
    mkdirSync(path.dirname(opts.reportPath), { recursive: true });
    writeFileSync(opts.reportPath, JSON.stringify(mutants));
    return { mutants, score: summarize(mutants) };
  },

  runOne(target, unit, mutant, testFile, opts) {
    const name = mutant.name!;
    return withMutmut(target, mutmutSettings(unit.source, [testFile]), opts, async (mutmut) => {
      await mutmut("run", "--max-children", String(opts.concurrency), name);
      const result = parseResults(await mutmut("results", "--all", "true")).find((each) => each.name === name);
      if (!result) return undefined;
      // The same name after the source changed can be another mutant.
      const source = readFileSync(path.join(target.dir, unit.source), "utf8");
      const shown = mutantFromDiff(source, unit.source, name, await mutmut("show", name));
      return shown.replacement === mutant.replacement ? result.status : undefined;
    });
  },

  applyMutant: ({ dir }, mutant) => patchMutant(dir, mutant),
};

/** The probe of a Python target: a pytest file that writes the same serialized results. */
export function pythonProbe(imports: string[], cases: { code: string }[]): string {
  const runs = cases.map(
    ({ code }) => `    try:
        result = __encode((
            ${code}
        ))
    except BaseException as error:
        result = {"threw": type(error).__name__, "message": str(error)}
    save(result)`,
  );
  return `import datetime as __datetime
import json as __json
import math as __math
import os as __os
${imports.join("\n")}


def __encode(value, seen=()):
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return int(value) if abs(value) < 2 ** 53 else {"$": "int", "value": str(value)}
    if isinstance(value, float):
        # JSON read by JavaScript would not tell 1.0 from 1.
        plain = __math.isfinite(value) and not value.is_integer()
        return value if plain else {"$": "float", "value": repr(value)}
    if isinstance(value, (__datetime.date, __datetime.time)):
        return {"$": type(value).__name__, "value": value.isoformat()}
    if isinstance(value, (bytes, bytearray, complex)):
        return {"$": type(value).__name__, "value": repr(value)}
    if id(value) in seen or len(seen) > 20:
        return {"$": "cycle"}
    inner = lambda item: __encode(item, seen + (id(value),))
    if isinstance(value, dict):
        return {"$": "Map", "entries": [[inner(k), inner(v)] for k, v in value.items()]}
    if isinstance(value, list):
        return [inner(item) for item in value]
    if isinstance(value, tuple):
        return {"$": "tuple", "values": [inner(item) for item in value]}
    if isinstance(value, (set, frozenset)):
        return {"$": "Set", "values": sorted((inner(item) for item in value), key=__json.dumps)}
    if isinstance(value, BaseException):
        return {"$": "Error", "name": type(value).__name__, "message": str(value)}
    text = repr(value)
    if " at 0x" not in text:
        return {"$": type(value).__name__, "value": text}
    # The default repr holds an address, which differs on every run.
    return {"$": type(value).__name__, "fields": inner(dict(getattr(value, "__dict__", {})))}


def test_graveyard_probe():
    results = []

    def write():
        with open(__os.environ["GRAVEYARD_PROBE_OUT"], "w", encoding="utf-8") as out:
            __json.dump(results, out)

    def save(value):
        results.append(value)
        write()

    write()
${runs.join("\n")}
`;
}
