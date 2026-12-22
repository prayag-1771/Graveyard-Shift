// Content hashes that tell whether a unit changed since its last scan. SPEC.md section 16.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { UnitConfig } from "../config.ts";

const slashes = (file: string) => file.replaceAll("\\", "/");

export function graveyardPath(template: string, unit: UnitConfig): string {
  return template
    .replace("{testDir}", () => path.posix.dirname(slashes(unit.tests[0]!)))
    .replace("{name}", () => unit.name);
}

/** A file that does not exist adds nothing. */
function hashFiles(targetDir: string, files: string[]): string {
  const hash = createHash("sha256");
  for (const file of files) {
    const full = path.join(targetDir, file);
    if (existsSync(full)) hash.update(readFileSync(full));
  }
  return hash.digest("hex");
}

export function sourceHash(targetDir: string, unit: UnitConfig): string {
  return hashFiles(targetDir, [unit.source]);
}

/** The unit's test files and its graveyard file, concatenated in sorted path order. */
export function testsHash(targetDir: string, unit: UnitConfig, graveyardTemplate: string): string {
  const files = new Set([...unit.tests, graveyardPath(graveyardTemplate, unit)].map(slashes));
  return hashFiles(targetDir, [...files].sort((a, b) => a.localeCompare(b, "en")));
}
