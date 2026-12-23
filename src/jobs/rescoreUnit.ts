// Job: re-run Stryker on a unit with the night's graveyard tests included.
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { readJson, writeJson, type JobHandler } from "../night.ts";
import { unitOf } from "../queue.ts";
import { engineFor } from "../engines/select.ts";
import { graveyardPath } from "./killMutant.ts";
import type { Scores } from "./mutateUnit.ts";

export function rescoreUnitJob(options: { strykerBin?: string } = {}): JobHandler {
  return async (item, { config, targetDir, nightDir, log }) => {
    const unit = unitOf(item);
    const dir = path.join(nightDir, "stryker");
    mkdirSync(dir, { recursive: true });
    const graveyardFile = graveyardPath(config.target.graveyardFile, unit);
    const target = { dir: targetDir, config: config.target };
    const { score } = await engineFor(config.target).runUnit(target, unit, {
      configPath: path.join(dir, `${unit.name}.after.config.json`),
      // One report per unit: this one replaces the baseline's, whose score is in scores.json.
      reportPath: path.join(dir, `${unit.name}.json`),
      concurrency: config.stryker.concurrency,
      mutantTimeoutMs: config.stryker.timeoutMs,
      runTimeoutMs: config.stryker.unitTimeoutMinutes * 60_000,
      bin: options.strykerBin,
      tests: existsSync(path.join(targetDir, graveyardFile)) ? [...unit.tests, graveyardFile] : unit.tests,
    });

    const scoresFile = path.join(nightDir, "scores.json");
    const scores = readJson<Scores>(scoresFile) ?? {};
    const baseline = scores[unit.name]?.baseline;
    if (!baseline) throw new Error(`No baseline score for ${unit.name}`);
    scores[unit.name] = { source: unit.source, baseline, after: score };
    writeJson(scoresFile, scores);

    const change = `${baseline.score.toFixed(1)}% -> ${score.score.toFixed(1)}%`;
    log.log("mutator", `${unit.name}: score ${change} with the graveyard tests`, { unit: unit.name, score });
    return { score: score.score };
  };
}
