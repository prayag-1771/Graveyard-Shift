// What earlier nights found out: an append-only JSONL file that outlives a night. SPEC.md section 16.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Rung } from "../config.ts";
import type { Mutant, Score } from "../tools/stryker.ts";

export interface UnitScan {
  type: "unit-scan";
  /** The unit's source path. */
  key: string;
  sourceHash: string;
  testsHash: string;
  night: string;
  mutants: number;
  survivors: number;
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

export const ledgerPath = (rootDir: string, targetName: string) =>
  path.join(rootDir, "state", targetName, "ledger.jsonl");

function parseEntry(line: string): LedgerEntry | undefined {
  try {
    const entry = JSON.parse(line) as LedgerEntry;
    if (typeof entry?.key !== "string") return undefined;
    if (entry.type === "unit-scan") {
      return typeof entry.sourceHash === "string" && typeof entry.testsHash === "string" ? entry : undefined;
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
