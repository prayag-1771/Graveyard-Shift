// Mechanical checks on the test block the writer added, with no model. SPEC.md section 18.

import { pyBlocks, pyLint } from "./pythonTests.ts";

const MAX_LINES = 40;

export interface LintContext {
  /** The unit's existing test file. */
  existingTest: string;
  /** Names that, called with no argument, read the clock: the library's own constructor. */
  clockNames: string[];
}

export interface TestBlock {
  name: string;
  /** From `test(` to its closing parenthesis. */
  code: string;
}

/**
 * The source with comments and the insides of strings and regular expressions blanked, at the same
 * length, so that what a test says is not taken for what it does. Template `${}` stays code.
 */
export function codeOnly(source: string): string {
  const out = source.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < Math.min(to, out.length); i++) if (out[i] !== "\n") out[i] = " ";
  };
  /** The end of a quoted or template text that starts after `from`. */
  const textEnd = (from: number, ends: (at: number) => boolean) => {
    let at = from;
    while (at < source.length && !ends(at)) at += source[at] === "\\" ? 2 : 1;
    return at;
  };
  /** How many braces are open inside each template `${`. */
  const templates: number[] = [];
  let last = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (source.startsWith("//", i) || source.startsWith("/*", i)) {
      const found = source.indexOf(c + source[i + 1] === "//" ? "\n" : "*/", i + 2);
      const end = found < 0 ? source.length : found + (source[i + 1] === "*" ? 2 : 0);
      blank(i, end);
      i = end;
    } else if (c === '"' || c === "'") {
      const end = textEnd(i + 1, (at) => source[at] === c || source[at] === "\n");
      blank(i + 1, end);
      i = end + 1;
      last = c;
    } else if (c === "`" || (c === "}" && templates.at(-1) === 0)) {
      if (c === "}") templates.pop();
      const end = textEnd(i + 1, (at) => source[at] === "`" || source.startsWith("${", at));
      blank(i + 1, end);
      const opens = source[end] === "$";
      if (opens) templates.push(0);
      i = end + (opens ? 2 : 1);
      last = opens ? "{" : "`";
    } else if (c === "/" && ("(,=:[!&|?{};+-*%<>~^}".includes(last) || /\breturn\s*$/.test(source.slice(i - 12, i)))) {
      let inClass = false;
      const end = textEnd(i + 1, (at) => {
        if (source[at] === "[") inClass = true;
        else if (source[at] === "]") inClass = false;
        return source[at] === "\n" || (source[at] === "/" && !inClass);
      });
      blank(i + 1, end);
      i = end + 1;
      last = "`";
    } else {
      if (templates.length > 0 && (c === "{" || c === "}")) templates[templates.length - 1]! += c === "{" ? 1 : -1;
      if (!/\s/.test(c)) last = c;
      i++;
    }
  }
  return out.join("");
}

/** The `test(...)` and `it(...)` blocks named "graveyard: ...", `.only` and the like included. */
export function graveyardBlocks(source: string): TestBlock[] {
  // No JavaScript file has a `def test_...` with such a docstring at the start of a line.
  const python = pyBlocks(source);
  if (python.length > 0) return python;
  const code = codeOnly(source);
  const starts = source.matchAll(/\b(?:test|it)(?:\.\w+)*\(\s*(['"`])(graveyard: (?:\\.|(?!\1|\\).)*)\1/g);
  return [...starts]
    .filter((match) => code[match.index] === source[match.index])
    .map((match) => {
      let depth = 0;
      let end = code.indexOf("(", match.index);
      for (; end < code.length; end++) {
        if (code[end] === "(") depth++;
        else if (code[end] === ")" && --depth === 0) break;
      }
      return { name: match[2]!, code: source.slice(match.index, end + 1) };
    });
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function readsClock(code: string, { existingTest, clockNames }: LintContext): boolean {
  if (/\bMockDate\s*\.\s*set\b|\buseFakeTimers\b|\bsetSystemTime\b/.test(codeOnly(existingTest))) return false;
  const names = clockNames.map(escape).join("|");
  const library = new RegExp(`(?<![.\\w$])(?:${names})(?:\\s*\\.\\s*(?:utc|tz))?\\s*\\(\\s*\\)`);
  const builtin = /\b(?:Date|performance)\s*\.\s*now\b|\bDate\s*\(\s*\)|\bnew\s+Date\b(?!\s*\()/;
  return builtin.test(code) || (names !== "" && library.test(code));
}

interface Rule {
  name: string;
  message: string;
  /** `code` is the block without its strings and comments, `raw` as written. */
  broken(code: string, raw: string, context: LintContext): boolean;
}

export const RULES: Rule[] = [
  { name: "expect", message: "it has no expect(", broken: (code) => !/\bexpect\s*\(/.test(code) },
  {
    name: "no-only-skip-todo",
    message: "it uses .only, .skip or .todo",
    broken: (code) => /\b(?:test|it|describe)(?:\s*\.\s*\w+)*\s*\.\s*(?:only|skip|todo)\b/.test(code),
  },
  { name: "no-snapshots", message: "it uses a snapshot", broken: (code) => /Snapshot\s*\(/.test(code) },
  { name: "no-real-clock", message: "it reads the real clock", broken: (code, _raw, context) => readsClock(code, context) },
  {
    name: "no-timers",
    message: "it uses timers",
    broken: (code) =>
      /\b(?:setTimeout|setInterval|setImmediate|queueMicrotask|nextTick|useFakeTimers|runAllTimers|runOnlyPendingTimers|advanceTimers\w*)\b/.test(
        code,
      ),
  },
  {
    name: "no-network",
    message: "it uses the network",
    broken: (code, raw) =>
      /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bhttps?\s*\.\s*(?:get|request)\s*\(/.test(code) ||
      /\b(?:require|import)\s*\(\s*['"](?:node:)?(?:https?|http2|net|tls|dns|dgram)['"]/.test(raw),
  },
  { name: "no-console", message: "it uses console", broken: (code) => /\bconsole\s*[.[]/.test(code) },
  { name: "max-40-lines", message: `it is over ${MAX_LINES} lines`, broken: (code) => code.split("\n").length > MAX_LINES },
];

/** Why the tests added to the graveyard file fail lint, or undefined when they pass. */
export function lintAddedTests(before: string, after: string, context: LintContext): string | undefined {
  const earlier = new Set(graveyardBlocks(before).map((block) => block.name));
  const added = graveyardBlocks(after).filter((block) => !earlier.has(block.name));
  if (added.length === 0) return 'lint graveyard-test: no new test(...) block named "graveyard: ..."';
  for (const { code: raw } of added) {
    if (/^(?:@|(?:async )?def )/.test(raw)) {
      const broken = pyLint(raw, context.existingTest);
      if (broken) return broken;
      continue;
    }
    const code = codeOnly(raw);
    const rule = RULES.find((candidate) => candidate.broken(code, raw, context));
    if (rule) return `lint ${rule.name}: ${rule.message}`;
  }
  return undefined;
}
