// Runs the night loop in its own process, so a test can kill it: night-child.ts <dir> [hang]
import { runNight } from "../../src/night.ts";
import { projectConfig, recordingHandler } from "./night-project.ts";

const [dir, hang] = process.argv.slice(2) as [string, string?];
await runNight({
  config: projectConfig(dir),
  handlers: { "mutate-unit": recordingHandler(dir, hang) },
  prepare: async () => {},
  leaseMs: 2000,
  heartbeatMs: 200,
});
