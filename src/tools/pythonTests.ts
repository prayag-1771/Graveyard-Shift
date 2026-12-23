// Graveyard tests in Python: a top-level test function whose docstring starts "graveyard: ".
// The counterparts of what testLint.ts and graveyardFile.ts do for JavaScript.
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runCommand } from "./exec.ts";
import type { TestBlock } from "./testLint.ts";

const MAX_LINES = 40;
const TEST_START =
  /^(?:@[^\n]*\n)*(?:async )?def (test\w*)\([^\n]*:[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]+[ru]?("""|''')[ \t]*(?:\r?\n[ \t]*)?(graveyard: [^\r\n]*?)[ \t]*(?=\2|\r?$)/gm;
const IMPORT = /^(?:from [\w.]+ import (?:\([^)]*\)|[^\r\n(]+)|import [^\r\n]+)/gm;

export type PythonBlock = TestBlock & { fn: string };

export function pyBlocks(source: string): PythonBlock[] {
  return [...source.matchAll(TEST_START)].map((match) => {
    const rest = source.slice(match.index + match[0].length).split("\n");
    // The body goes on while lines are blank or indented.
    let end = 1;
    while (end < rest.length && /^(\s|$)/.test(rest[end]!)) end++;
    const code = `${match[0]}${rest.slice(0, end).join("\n")}`.trimEnd();
    return { fn: match[1]!, name: match[3]!, code };
  });
}

const importsOf = (source: string) => source.match(IMPORT) ?? [];
const normalized = (statement: string) => statement.replace(/\s+/g, " ").trim();

function addImports(source: string, statements: string[]): string {
  const have = new Set(importsOf(source).map(normalized));
  const fresh = statements.filter((statement) => {
    const key = normalized(statement);
    return !have.has(key) && Boolean(have.add(key));
  });
  if (fresh.length === 0) return source;
  const last = [...source.matchAll(IMPORT)].at(-1);
  const at = last ? last.index + last[0].length : 0;
  const block = fresh.join("\n");
  if (last) return `${source.slice(0, at)}\n${block}${source.slice(at)}`;
  return `${block}\n${source}`;
}

const append = (source: string, parts: string[]) =>
  parts.length === 0 ? source : `${source.trimEnd()}${source.trim() === "" ? "" : "\n\n\n"}${parts.join("\n\n\n")}\n`;

export function pyNewGraveyard(existingTest: string): string {
  const lines = importsOf(existingTest);
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

export function pyNewTests(base: string, code: string) {
  const earlier = new Set(pyBlocks(base).map((block) => block.fn));
  const imports = importsOf(code);
  let body = code.replace(IMPORT, "").trim();
  const blocks = pyBlocks(body);
  const repeated = blocks.filter((block) => earlier.has(block.fn));
  for (const block of repeated) body = body.replace(block.code, "").trim();
  const names = blocks.filter((block) => !earlier.has(block.fn)).map((block) => block.name);
  if (repeated.length > 0 && names.length === 0) {
    throw new Error(`the file already has ${repeated[0]!.fn}: send only your new test, under its own function name`);
  }
  return { names, imports: [...imports], body };
}

export function pyWithTests(base: string, added: { imports: string[]; body: string }[]): string {
  const imports = added.flatMap((each) => each.imports);
  return append(addImports(base, imports), added.map((each) => each.body).filter(Boolean));
}

export function pyPutBack(before: string, after: string): { code: string; dropped: string[] } {
  const kept = new Set(pyBlocks(after).map((block) => block.fn));
  const lost = pyBlocks(before).filter((block) => !kept.has(block.fn));
  if (lost.length === 0) return { code: after, dropped: [] };
  const code = append(addImports(after, [...importsOf(before)]), lost.map((block) => block.code));
  return { code, dropped: lost.map((block) => block.name) };
}

/** `scratch` is a path without extension. */
export async function pyParses(code: string, scratch: string, python: string): Promise<boolean> {
  const file = `${scratch}.py`;
  writeFileSync(file, code);
  try {
    const script = "import ast, sys; ast.parse(open(sys.argv[1], 'rb').read())";
    const run = await runCommand(python, ["-I", "-c", script, file], { cwd: path.dirname(file), timeoutMs: 60_000 });
    return run.exitCode === 0;
  } finally {
    rmSync(file, { force: true });
  }
}

/** The code without comments and the insides of strings. */
const codeOnly = (source: string) =>
  source.replace(/("""|''')[\s\S]*?\1|(["'])(?:\\.|(?!\2)[^\\\n])*\2|#[^\n]*/g, (text) => (text[0] === "#" ? "" : '""'));

const RULES: [name: string, message: string, broken: (code: string, existingTest: string) => boolean][] = [
  ["assert", "it has no assert", (code) => !/\bassert\b|\bpytest\s*\.\s*raises\b/.test(code)],
  ["no-only-skip-todo", "it is skipped or expected to fail", (code) => /\bpytest\s*(?:\.\s*mark)?\s*\.\s*(?:skip|skipif|xfail)\b/.test(code)],
  [
    "no-real-clock",
    "it reads the real clock",
    (code, existingTest) =>
      !/\bfreeze_time\b|\bfreezegun\b|\btime_machine\b/.test(codeOnly(existingTest)) &&
      /\b(?:now|utcnow|today)\s*\(\s*\)|\btime\s*\.\s*time\s*\(/.test(code),
  ],
  ["no-timers", "it uses timers", (code) => /\bsleep\s*\(|\bTimer\s*\(/.test(code)],
  ["no-network", "it uses the network", (code) => /\b(?:requests|urllib|socket|httpx)\b|\bhttp\s*\.\s*client\b/.test(code)],
  ["no-console", "it prints", (code) => /\bprint\s*\(/.test(code)],
  [`max-${MAX_LINES}-lines`, `it is over ${MAX_LINES} lines`, (code) => code.split("\n").length > MAX_LINES],
];

/** Why one added test fails lint, or undefined when it passes. */
export function pyLint(block: string, existingTest: string): string | undefined {
  const code = codeOnly(block);
  const rule = RULES.find(([, , broken]) => broken(code, existingTest));
  return rule && `lint ${rule[0]}: ${rule[1]}`;
}
