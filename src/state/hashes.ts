// Content hashes that tell whether a unit changed since its last scan. SPEC.md section 16.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { UnitConfig } from "../config.ts";
import { git } from "../tools/git.ts";

const slashes = (file: string) => file.replaceAll("\\", "/");

export function graveyardPath(template: string, unit: UnitConfig): string {
  return template
    .replace("{testDir}", () => path.posix.dirname(slashes(unit.tests[0]!)))
    .replace("{name}", () => unit.name);
}

export interface UnitHashes {
  sourceHash: string;
  testsHash: string;
}

/** A file's content at `ref`, or in the working tree without one; undefined when it does not exist. */
async function content(targetDir: string, file: string, ref?: string): Promise<string | Buffer | undefined> {
  if (ref === undefined) {
    const full = path.join(targetDir, file);
    return existsSync(full) ? readFileSync(full) : undefined;
  }
  if ((await git(targetDir, ["ls-tree", "--name-only", ref, "--", file])) === "") return undefined;
  return git(targetDir, ["show", `${ref}:${file}`]);
}

/** A file that does not exist adds nothing. */
async function hashFiles(targetDir: string, files: string[], ref?: string): Promise<string> {
  const hash = createHash("sha256");
  for (const file of files) {
    const data = await content(targetDir, file, ref);
    if (data !== undefined) hash.update(data);
  }
  return hash.digest("hex");
}

/** The source, and the test files with the graveyard file, concatenated in sorted path order. */
export async function unitHashes(
  targetDir: string,
  unit: UnitConfig,
  graveyardTemplate: string,
  ref?: string,
): Promise<UnitHashes> {
  const tests = new Set([...unit.tests, graveyardPath(graveyardTemplate, unit)].map(slashes));
  return {
    sourceHash: await hashFiles(targetDir, [slashes(unit.source)], ref),
    testsHash: await hashFiles(targetDir, [...tests].sort((a, b) => a.localeCompare(b, "en")), ref),
  };
}
