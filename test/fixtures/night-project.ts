// A temporary project for night tests, with fake job handlers instead of Stryker and models.
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, type LoadedConfig } from "../../src/config.ts";
import type { JobHandler } from "../../src/night.ts";
import { readQueueItems } from "../../src/queue.ts";

/** The jobs of every queue of a night: the main one and each worker's. */
export const allJobs = (nightDir: string) => ({
  list: ({ kind }: { kind?: string } = {}) => readQueueItems(nightDir).filter((item) => !kind || item.kind === kind),
});

export function makeProject(unitNames: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), "graveyard-night-"));
  const repoConfig = path.join(import.meta.dirname, "..", "..", "graveyard.config.json");
  const config = JSON.parse(readFileSync(repoConfig, "utf8"));
  config.units = unitNames.map((name) => ({ name, source: `src/${name}.js`, tests: [`test/${name}.test.js`] }));
  // Which writers and models the repository itself uses must not change what a test does.
  delete config.ladder;
  delete config.witness;
  delete config.target.lintCommand;
  delete config.target.lintFixCommand;
  // No test may hold the machine awake.
  config.awake = false;
  config.models = { triage: "google:gemini-3.5-flash", writer: "google:gemini-3.5-flash" };
  // Nor must the free space of the machine that runs the tests.
  config.disk = { minFreeMb: 2, stopFreeMb: 1 };
  // Nor the time of day: a night takes no new jobs 45 minutes before `until`, so it is always far
  // ahead of the real clock. A test with a clock of its own passes its own `until`.
  const later = new Date(Date.now() + 6 * 60 * 60_000);
  config.until = `${String(later.getHours()).padStart(2, "0")}:${String(later.getMinutes()).padStart(2, "0")}`;
  writeFileSync(path.join(dir, "graveyard.config.json"), JSON.stringify(config));
  return dir;
}

export const projectConfig = (dir: string): LoadedConfig => loadConfig({ rootDir: dir, env: {} });

/** Appends one line per run to calls.txt; never returns for the job named `hang`. */
export function recordingHandler(dir: string, hang?: string): JobHandler {
  return async (item) => {
    const { name } = item.payload.unit as { name: string };
    appendFileSync(path.join(dir, "calls.txt"), `${name}\n`);
    if (name === hang) {
      await new Promise(() => setInterval(() => {}, 1000));
    }
  };
}

export const calls = (dir: string): string[] => readFileSync(path.join(dir, "calls.txt"), "utf8").trim().split("\n");
