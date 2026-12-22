// Applies one mutant to a source file and restores it from HEAD. SPEC.md section 17.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readJson, writeJson } from "../night.ts";
import { workerDir } from "../workers.ts";
import { git } from "./git.ts";
import type { Mutant } from "./stryker.ts";

/** Written before a source file is patched, so that a restart knows what to restore. */
const journalFile = (nightDir: string, worker?: number) =>
  path.join(nightDir, worker === undefined ? "patch.json" : `patch-w${worker}.json`);

/** Lines and columns both start at 1, as the report gives them; the end column is exclusive. */
export function patchedSource(source: string, { location, replacement }: Mutant): string {
  const starts = [source.startsWith("\uFEFF") ? 1 : 0];
  for (let at = source.indexOf("\n"); at >= 0; at = source.indexOf("\n", at + 1)) starts.push(at + 1);
  const offset = ({ line, column }: Mutant["location"]["start"]) => {
    const start = starts[line - 1];
    if (start === undefined) throw new Error(`The mutant's line ${line} is not in the file`);
    return start + column - 1;
  };
  return source.slice(0, offset(location.start)) + replacement + source.slice(offset(location.end));
}

export async function applyMutant(
  targetDir: string,
  nightDir: string,
  mutant: Mutant,
  mutantKey: string,
  worker?: number,
): Promise<void> {
  const file = path.join(targetDir, mutant.file);
  const patched = patchedSource(readFileSync(file, "utf8"), mutant);
  writeJson(journalFile(nightDir, worker), { file: mutant.file, mutantKey });
  writeFileSync(file, patched);
}

/** Restores the file the night's journal names, if there is one, and returns it. */
export async function restoreMutant(targetDir: string, nightDir: string, worker?: number): Promise<string | undefined> {
  const journal = readJson<{ file: string }>(journalFile(nightDir, worker));
  if (!journal) return undefined;
  // The crew never changes source files, so HEAD is always the right content.
  await git(targetDir, ["checkout", "HEAD", "--", journal.file]);
  rmSync(journalFile(nightDir, worker), { force: true });
  return journal.file;
}

/** A night that was killed may never be resumed, so every night's journal is looked at. */
export async function restoreLeftovers(runsDir: string, targetDir: string): Promise<string[]> {
  if (!existsSync(runsDir) || !existsSync(path.join(targetDir, ".git"))) return [];
  const restored: string[] = [];
  for (const night of readdirSync(runsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    const nightDir = path.join(runsDir, night.name);
    for (const name of readdirSync(nightDir)) {
      const journal = /^patch(?:-w(\d+))?\.json$/.exec(name);
      if (!journal) continue;
      const worker = journal[1] === undefined ? undefined : Number(journal[1]);
      const dir = worker === undefined ? targetDir : workerDir(targetDir, worker);
      // A worktree that is gone took its patched file with it.
      if (!existsSync(path.join(dir, ".git"))) rmSync(path.join(nightDir, name), { force: true });
      else {
        const file = await restoreMutant(dir, nightDir, worker);
        if (file !== undefined) restored.push(file);
      }
    }
  }
  return restored;
}
