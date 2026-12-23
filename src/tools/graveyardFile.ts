// Adding tests to a graveyard file without losing any that are in it. SPEC.md sections 7 and 10.
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runCommand } from "./exec.ts";
import { pyBlocks, pyNewGraveyard, pyNewTests, pyPutBack, pyWithTests } from "./pythonTests.ts";
import { codeOnly, graveyardBlocks, type TestBlock } from "./testLint.ts";

/** A top-level import or require statement, on one line or, for `import {...}`, several. */
const IMPORT =
  /^(?:import\s+(?:[\w$\s{},*]+?\s+from\s+)?(['"])[^'"\n]+\1|(?:(?:const|let|var)\s+(?:\{[^{}]*\}|[\w$]+)\s*=\s*)?require\s*\(\s*(['"])[^'"\n]+\2\s*\)(?:\.[\w$]+)*)[ \t]*;?[ \t]*(?:\/\/[^\r\n]*)?(?=\r?$)/gm;

interface Import {
  text: string;
  start: number;
  end: number;
}

function importsOf(source: string): Import[] {
  const code = codeOnly(source);
  return [...source.matchAll(IMPORT)]
    .filter((match) => code[match.index] === source[match.index])
    .map((match) => ({ text: match[0], start: match.index, end: match.index + match[0].length }));
}

/** The names an import statement declares. */
function bindings(statement: string): string[] {
  const clause =
    /^import\s+(?:type\s+)?([\s\S]*?)\s+from\s/.exec(statement)?.[1] ??
    /^(?:const|let|var)\s+(\{[^}]*\}|[\w$]+)/.exec(statement)?.[1];
  return (clause ?? "")
    .replace(/[{}]/g, ",")
    .split(",")
    .map((part) => part.trim().split(/\s*:\s*|\s+/).at(-1)!)
    .filter(Boolean);
}

const normalized = (statement: string) =>
  statement.replace(/\/\/[^'"\n]*$/, "").replace(/\s+/g, "").replace(/"/g, "'").replace(/;$/, "");

/**
 * Puts the imports the source does not have after those it starts with. One that would declare a
 * taken name again is left out too: the file would no longer parse.
 */
function addImports(source: string, statements: string[]): string {
  const present = importsOf(source);
  const have = new Set(present.map((each) => normalized(each.text)));
  const taken = new Set(present.flatMap((each) => bindings(each.text)));
  const fresh: string[] = [];
  for (const statement of statements) {
    const names = bindings(statement);
    if (have.has(normalized(statement)) || (names.length > 0 && names.every((name) => taken.has(name)))) continue;
    have.add(normalized(statement));
    for (const name of names) taken.add(name);
    fresh.push(statement.trim());
  }
  if (fresh.length === 0) return source;

  const code = codeOnly(source);
  let at = 0;
  for (const each of present) {
    if (code.slice(at, each.start).trim() !== "") break;
    at = each.end;
  }
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const block = fresh.join(eol);
  if (at > 0) return `${source.slice(0, at)}${eol}${block}${source.slice(at)}`;
  return source === "" ? `${block}${eol}` : `${block}${eol}${source}`;
}

/** The source without these spans, each with the semicolon and line end after it. */
function without(source: string, spans: { start: number; end: number }[]): string {
  let out = source;
  for (const { start, end } of [...spans].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, start) + out.slice(end).replace(/^[ \t]*;?[ \t]*(?:\r?\n)?/, "");
  }
  return out;
}

const spanOf = (source: string, block: TestBlock) => {
  const start = source.indexOf(block.code);
  return { start, end: start + block.code.length };
};

function append(source: string, parts: string[]): string {
  if (parts.length === 0) return source;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const body = parts.map((part) => part.replace(/\r?\n/g, eol)).join(eol + eol);
  const gap = source === "" ? "" : source.endsWith("\n") ? eol : eol + eol;
  return `${source}${gap}${body}${eol}`;
}

/** A new graveyard file starts with the existing test file's imports, their paths made its own. */
export function newGraveyard(existingTest: string, existingTestFile: string, graveyardFile: string): string {
  if (graveyardFile.endsWith(".py")) return pyNewGraveyard(existingTest);
  const from = path.posix.dirname(existingTestFile);
  const to = path.posix.dirname(graveyardFile);
  const moved = (quoted: string, quote: string, specifier: string) => {
    if (from === to) return quoted;
    const relative = path.posix.relative(to, path.posix.join(from, specifier));
    return `${quote}${relative.startsWith(".") ? relative : `./${relative}`}${quote}`;
  };
  const lines = importsOf(existingTest).map((each) => each.text.replace(/(['"])(\.\.?(?:\/[^'"\n]*)?)\1/, moved));
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

export interface Added {
  names: string[];
  imports: string[];
  body: string;
}

/** Splits what a writer sends into imports and the rest, leaving out tests that `base` already has. */
export function newTests(base: string, code: string, python = false): Added {
  if (python) return pyNewTests(base, code);
  const earlier = new Set(graveyardBlocks(base).map((block) => block.name));
  const imports = importsOf(code);
  const rest = without(code, imports);
  const blocks = graveyardBlocks(rest);
  const repeated = blocks.filter((block) => earlier.has(block.name));
  const body = without(rest, repeated.map((block) => spanOf(rest, block))).trim();
  const names = blocks.filter((block) => !earlier.has(block.name)).map((block) => block.name);
  if (repeated.length > 0 && names.length === 0) {
    throw new Error(`the file already has a test named "${repeated[0]!.name}": send only your new test, under its own name`);
  }
  return { names, imports: imports.map((each) => each.text), body };
}

/** `base` with the tests added at the end and their new imports at the top. */
export function withTests(base: string, added: Added[], python = false): string {
  if (python) return pyWithTests(base, added);
  const imports = added.flatMap((each) => each.imports);
  return append(addImports(base, imports), added.map((each) => each.body).filter(Boolean));
}

/** Puts the tests of `before` that `after` no longer has back, with any import they may need. */
export function putBack(before: string, after: string): { code: string; dropped: string[] } {
  if (pyBlocks(before).length > 0) return pyPutBack(before, after);
  const kept = new Set(graveyardBlocks(after).map((block) => block.name));
  const lost = graveyardBlocks(before).filter((block) => !kept.has(block.name));
  if (lost.length === 0) return { code: after, dropped: [] };
  const imports = importsOf(before).map((each) => each.text);
  const code = append(
    addImports(after, imports),
    lost.map((block) => `${block.code};`),
  );
  return { code, dropped: lost.map((block) => block.name) };
}

/** Whether node can parse the code, as a module or as a script. `scratch` is a path without extension. */
export async function parses(code: string, scratch: string, typescript: boolean): Promise<boolean> {
  for (const extension of typescript ? [".mts", ".cts"] : [".mjs", ".cjs"]) {
    const file = `${scratch}${extension}`;
    writeFileSync(file, code);
    try {
      const run = await runCommand("node", ["--check", file], { cwd: path.dirname(file), timeoutMs: 60_000 });
      if (run.exitCode === 0) return true;
    } finally {
      rmSync(file, { force: true });
    }
  }
  return false;
}
