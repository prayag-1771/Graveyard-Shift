// Fake jobs for a night with two workers: each kill commits its unit's graveyard file.
import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Handlers } from "../../src/night.ts";
import { enqueueKillMutant, unitOf } from "../../src/queue.ts";
import { commitFile, findCommitByTrailer, git } from "../../src/tools/git.ts";
import { mutant } from "./kill-project.ts";

// One unit for each of two workers.
export const mathUnit = { name: "math", source: "src/math.js", tests: ["test/math.test.js"] };
export const otherUnit = { name: "other", source: "src/other.js", tests: ["test/other.test.js"] };

/** With `together`, a kill waits for the other one to have started, so both must run at once. */
export function workerHandlers(dir: string, { together = false } = {}): Handlers {
  let started = 0;
  return {
    "mutate-unit": async (item, { queue }) => {
      for (const unit of [mathUnit, otherUnit]) {
        enqueueKillMutant(queue, unit, { ...mutant, file: unit.source }, item.priority);
      }
    },
    "kill-mutant": async (item, { worker, targetDir, nightBranch }) => {
      const { name } = unitOf(item);
      started++;
      for (const limit = Date.now() + 30_000; together && started < 2; await sleep(10)) {
        if (Date.now() > limit) throw new Error("the workers did not run side by side");
      }
      const branch = (await git(targetDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
      appendFileSync(path.join(dir, "workers.txt"), `${worker} ${branch} ${name}\n`);
      const trailer = `Mutant-Id: ${item.idempotencyKey}`;
      let commit = await findCommitByTrailer(targetDir, trailer, "HEAD", nightBranch!);
      if (!commit) {
        const file = `test/${name}.graveyard.test.js`;
        writeFileSync(path.join(targetDir, file), `// ${name}\n`);
        commit = await commitFile(targetDir, file, `kill ${name}\n\n${trailer}\n`);
      }
      return { verdict: "killed", commit };
    },
  };
}
