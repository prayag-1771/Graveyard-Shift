// What earlier nights found out: an append-only JSONL file that outlives a night. SPEC.md section 16.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ConfigError, pathInside, type Rung } from "../config.ts";
import type { Mutant, Score } from "../tools/stryker.ts";

export interface UnitScan {
  type: "unit-scan";
  /** The unit's source path. */
  key: string;
  sourceHash: string;
  testsHash: string;
  night: string;
  mutants: number;
  /** The surviving and NoCoverage mutants. A number in entries of an older version: no list. */
  survivors: Mutant[] | number;
  score: Score;
}

export interface MutantEntry {
  type: "mutant";
  /** The mutant key of section 6. */
  key: string;
  verdict: "killed" | "equivalent" | "dead";
  night: string;
  /** When the last attempt ended. A night's name need not be a date. */
  at: string;
  commit?: string;
  reason?: string;
  writer?: Rung;
  attempts: number;
  costUsd: number;
  witness?: unknown;
  /** Probe cases run on both versions; with no witness, they found no difference. */
  probeCases?: number;
  /** The key holds only a hash of the replacement, so a retry needs the mutant itself. */
  mutant: Mutant;
}

export type LedgerEntry = UnitScan | MutantEntry;

export interface Ledger {
  unit(source: string): UnitScan | undefined;
  mutant(key: string): MutantEntry | undefined;
  /** The latest entry of every mutant. */
  mutants(): MutantEntry[];
  append(entry: LedgerEntry): void;
}

/** What --ledger may name: no separators and no leading dot. */
export const LEDGER_NAME = /^(?!\.)[A-Za-z0-9._-]{1,64}$/;
export const LEDGER_NAME_RULE = '--ledger may hold 1 to 64 letters, digits, ".", "_" and "-", without a leading dot';

/** state/<target name>/<name>.jsonl, which must stay inside the state directory. */
export function ledgerPath(rootDir: string, targetName: string, name?: string): string {
  if (name !== undefined && !LEDGER_NAME.test(name)) throw new ConfigError(LEDGER_NAME_RULE);
  const stateDir = path.join(rootDir, "state");
  const file = path.join(stateDir, targetName, `${name ?? "ledger"}.jsonl`);
  const relative = path.relative(stateDir, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ConfigError("--ledger: resolves outside the state directory");
  }
  if (name !== undefined) {
    // Nor may a link lead elsewhere, also before the file exists.
    pathInside(rootDir, "state", "--ledger");
    pathInside(stateDir, targetName, "--ledger");
    pathInside(stateDir, relative, "--ledger");
  }
  return file;
}

function parseEntry(line: string): LedgerEntry | undefined {
  try {
    const entry = JSON.parse(line) as LedgerEntry;
    if (typeof entry?.key !== "string") return undefined;
    if (entry.type === "unit-scan") {
      const listed = Array.isArray(entry.survivors)
        ? entry.survivors.every((m) => typeof m?.file === "string" && typeof m.location?.start?.line === "number")
        : typeof entry.survivors === "number";
      return typeof entry.sourceHash === "string" && typeof entry.testsHash === "string" && listed ? entry : undefined;
    }
    return entry.type === "mutant" && typeof entry.mutant?.file === "string" ? entry : undefined;
  } catch {
    return undefined;
  }
}

/** Loads the file; the last entry per type and key wins. `warn` hears of lines that were skipped. */
export function openLedger(file: string, warn: (message: string) => void = () => {}): Ledger {
  const units = new Map<string, UnitScan>();
  const mutants = new Map<string, MutantEntry>();
  const remember = (entry: LedgerEntry) => {
    if (entry.type === "unit-scan") units.set(entry.key, entry);
    else mutants.set(entry.key, entry);
  };

  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  for (const [index, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    const entry = parseEntry(line);
    if (entry) remember(entry);
    // A kill can leave a torn line.
    else warn(`skipped unreadable line ${index + 1} of the ledger`);
  }
  // The next entry must not be glued to a torn one.
  let torn = text !== "" && !text.endsWith("\n");

  return {
    unit: (source) => units.get(source),
    mutant: (key) => mutants.get(key),
    mutants: () => [...mutants.values()],
    append(entry) {
      mkdirSync(path.dirname(file), { recursive: true });
      const fd = openSync(file, "a");
      try {
        writeFileSync(fd, `${torn ? "\n" : ""}${JSON.stringify(entry)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      torn = false;
      remember(entry);
    },
  };
}
