// Job: run Stryker on a unit and enqueue its survivors.
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { writeJson, readJson, type JobHandler } from "../night.ts";
import { enqueueKillMutant, unitOf } from "../queue.ts";
import { graveyardPath } from "../state/hashes.ts";
import { mutantKey, survivors, type Score } from "../engines/engine.ts";
import { engineFor } from "../engines/select.ts";

export type Scores = Record<string, { source: string; baseline: Score; after?: Score }>;

export function mutateUnitJob(options: { strykerBin?: string } = {}): JobHandler {
  return async (item, { config, targetDir, nightDir, queue, log, ledger }) => {
    const unit = unitOf(item);
    const dir = path.join(nightDir, "stryker");
    mkdirSync(dir, { recursive: true });
    // Tests of earlier nights that were merged count, or their mutants would survive again.
    const graveyardFile = graveyardPath(config.target.graveyardFile, unit);
    const tests = existsSync(path.join(targetDir, graveyardFile)) ? [...unit.tests, graveyardFile] : unit.tests;
    const target = { dir: targetDir, config: config.target };
    const { mutants, score } = await engineFor(config.target).runUnit(target, unit, {
      configPath: path.join(dir, `${unit.name}.config.json`),
      reportPath: path.join(dir, `${unit.name}.json`),
      concurrency: config.stryker.concurrency,
      mutantTimeoutMs: config.stryker.timeoutMs,
      runTimeoutMs: config.stryker.unitTimeoutMinutes * 60_000,
      bin: options.strykerBin,
      tests,
    });

    const scoresFile = path.join(nightDir, "scores.json");
    const scores = readJson<Scores>(scoresFile) ?? {};
    scores[unit.name] = { source: unit.source, baseline: score };
    writeJson(scoresFile, scores);

    const alive = survivors(mutants);
    const known = (key: string) => item.payload.scan === "rescan" && ledger?.mutant(key)?.verdict === "equivalent";
    const wanted = alive.filter((mutant) => !known(mutantKey(mutant)));
    for (const mutant of wanted) enqueueKillMutant(queue, unit, mutant, item.priority);
    if (wanted.length < alive.length) {
      log.log("mutator", `${unit.name}: ${alive.length - wanted.length} known-equivalent mutant(s) not queued`);
    }
    log.log("mutator", `${unit.name}: ${score.total} mutants, ${alive.length} survived (score ${score.score.toFixed(1)}%)`, {
      unit: unit.name,
      score,
    });
    const { sourceHash, testsHash } = item.payload;
    return {
      mutants: score.total,
      // All of them, known-equivalent ones too: a later night retries from this list.
      survivors: JSON.parse(JSON.stringify(alive)),
      score: { ...score },
      ...(typeof sourceHash === "string" && typeof testsHash === "string" && { sourceHash, testsHash }),
    };
  };
}
