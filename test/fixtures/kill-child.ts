// Runs a night with the kill-mutant job in its own process, so a test can kill it: kill-child.ts <dir> [hang]
import { writeFileSync } from "node:fs";
import path from "node:path";
import { killMutantJob } from "../../src/jobs/killMutant.ts";
import { runNight } from "../../src/night.ts";
import { countingModel, goodTest, triageReply } from "./kill-project.ts";
import { projectConfig } from "./night-project.ts";

const [dir, hang] = process.argv.slice(2) as [string, string?];
const write = { content: "", toolCalls: [{ id: "w", name: "write_graveyard_test", arguments: { code: goodTest } }] };

await runNight({
  config: projectConfig(dir),
  handlers: {
    "kill-mutant": killMutantJob({
      triageModel: countingModel(dir, "triage-model", [triageReply("killable")]),
      writerModel: countingModel(dir, "writer-model", [write]),
      runMutant: async () => {
        if (hang) {
          writeFileSync(path.join(dir, "verifying"), "");
          await new Promise(() => setInterval(() => {}, 1000));
        }
        return "Killed";
      },
    }),
  },
  prepare: async () => {},
  leaseMs: 2000,
  heartbeatMs: 200,
});
