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

const nightFolders = (runsDir: string) =>
  existsSync(runsDir)
    ? readdirSync(runsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(runsDir, entry.name))
    : [];

const journalsIn = (folder: string) =>
  (existsSync(folder) ? readdirSync(folder) : []).flatMap((name) => {
    const match = /^patch(?:-w(\d+))?\.json$/.exec(name);
    return match ? [{ name, worker: match[1] === undefined ? undefined : Number(match[1]) }] : [];
  });

/**
 * A night that was killed may never be resumed, so every night's journal is looked at. `target`
 * also looks in the folder a fleet keeps for it, and with `ownOnly` only there.
 */
export async function restoreLeftovers(
  runsDir: string,
  targetDir: string,
  target?: string,
  ownOnly = false,
): Promise<string[]> {
  if (!existsSync(path.join(targetDir, ".git"))) return [];
  const restored: string[] = [];
  const folders = nightFolders(runsDir).flatMap((night) => [
    ...(ownOnly ? [] : [night]),
    ...(target === undefined ? [] : [path.join(night, target)]),
  ]);
  for (const folder of folders) {
    for (const { name, worker } of journalsIn(folder)) {
      const dir = worker === undefined ? targetDir : workerDir(targetDir, worker);
      // A worktree that is gone took its patched file with it.
      if (!existsSync(path.join(dir, ".git"))) rmSync(path.join(folder, name), { force: true });
      else {
        const file = await restoreMutant(dir, folder, worker);
        if (file !== undefined) restored.push(file);
      }
    }
  }
  return restored;
}

/**
 * A journal in a night's own folder does not say which target it was. HEAD is right for a source
 * file in any of them, so it is restored in each that has the file.
 */
export async function restoreSharedLeftovers(runsDir: string, targetDirs: string[]): Promise<string[]> {
  const restored: string[] = [];
  for (const night of nightFolders(runsDir)) {
    for (const { name, worker } of journalsIn(night)) {
      const journal = readJson<{ file: string }>(path.join(night, name))!;
      for (const targetDir of targetDirs) {
        const dir = worker === undefined ? targetDir : workerDir(targetDir, worker);
        if (!existsSync(path.join(dir, ".git")) || !existsSync(path.join(dir, journal.file))) continue;
        await git(dir, ["checkout", "HEAD", "--", journal.file]);
        restored.push(journal.file);
      }
      rmSync(path.join(night, name), { force: true });
    }
  }
  return restored;
}
