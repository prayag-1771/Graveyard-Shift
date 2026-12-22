// Job: run Stryker on a unit and enqueue its survivors.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { writeJson, readJson, type JobHandler } from "../night.ts";
import { enqueueKillMutant, unitOf } from "../queue.ts";
import { runUnit, survivors, type Score } from "../tools/stryker.ts";

export type Scores = Record<string, { source: string; baseline: Score; after?: Score }>;

export function mutateUnitJob(options: { strykerBin?: string } = {}): JobHandler {
  return async (item, { config, targetDir, nightDir, queue, log }) => {
    const unit = unitOf(item);
    const dir = path.join(nightDir, "stryker");
    mkdirSync(dir, { recursive: true });
    const { mutants, score } = await runUnit({
      targetDir,
      configPath: path.join(dir, `${unit.name}.config.json`),
      reportPath: path.join(dir, `${unit.name}.json`),
      testCommand: config.target.testCommand,
      concurrency: config.stryker.concurrency,
      mutantTimeoutMs: config.stryker.timeoutMs,
      runTimeoutMs: config.stryker.unitTimeoutMinutes * 60_000,
      strykerBin: options.strykerBin,
      source: unit.source,
      tests: unit.tests,
    });

    const scoresFile = path.join(nightDir, "scores.json");
    const scores = readJson<Scores>(scoresFile) ?? {};
    scores[unit.name] = { source: unit.source, baseline: score };
    writeJson(scoresFile, scores);

    const alive = survivors(mutants);
    for (const mutant of alive) enqueueKillMutant(queue, unit, mutant, item.priority);
    log.log("mutator", `${unit.name}: ${score.total} mutants, ${alive.length} survived (score ${score.score.toFixed(1)}%)`, {
      unit: unit.name,
      score,
    });
    return { mutants: score.total, survivors: alive.length };
  };
}
