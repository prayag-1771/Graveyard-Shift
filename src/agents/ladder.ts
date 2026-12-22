// Which writer takes which attempt, and what each mutant has cost. SPEC.md section 16.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Rung, Writer } from "../config.ts";

interface LadderConfig {
  writer: Writer;
  ladder?: Rung[];
}

/** Without a ladder every attempt goes to config.writer. */
export function ladderOf({ writer, ladder }: LadderConfig): Rung[] {
  return ladder ?? [writer === "omega" ? "omega:writer" : "tirion"];
}

/** Attempts start at 1; those past the end of the ladder stay on its last writer. */
export function pickWriter(config: LadderConfig, attempt: number): Rung {
  const ladder = ladderOf(config);
  return ladder[Math.min(attempt, ladder.length) - 1]!;
}

/** The last writer of a mutant and what all its attempts tonight cost. */
export interface WriterRecord {
  writer?: Rung;
  costUsd: number;
  /** The part of costUsd that a subscription covered, so it is not counted against the budget. */
  coveredUsd?: number;
}

const recordFile = (nightDir: string, key: string) =>
  path.join(nightDir, "writers", `${createHash("sha256").update(key).digest("hex")}.json`);

export function readWriterRecord(nightDir: string, key: string): WriterRecord {
  const file = recordFile(nightDir, key);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as WriterRecord) : { costUsd: 0 };
}

export function updateWriterRecord(
  nightDir: string,
  key: string,
  change: { writer?: Rung; addUsd?: number; addCoveredUsd?: number },
): void {
  const { writer, costUsd, coveredUsd = 0 } = readWriterRecord(nightDir, key);
  const file = recordFile(nightDir, key);
  mkdirSync(path.dirname(file), { recursive: true });
  const record: WriterRecord = {
    writer: change.writer ?? writer,
    costUsd: costUsd + (change.addUsd ?? 0),
    coveredUsd: coveredUsd + (change.addCoveredUsd ?? 0),
  };
  writeFileSync(`${file}.tmp`, `${JSON.stringify(record)}\n`);
  renameSync(`${file}.tmp`, file);
}
