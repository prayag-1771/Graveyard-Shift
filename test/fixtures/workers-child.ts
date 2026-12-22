// Runs a night with two workers in its own process, so a test can kill it: workers-child.ts <dir>
import { runNight } from "../../src/night.ts";
import { projectConfig } from "./night-project.ts";
import { workerHandlers } from "./workers-project.ts";

await runNight({
  config: projectConfig(process.argv[2]!),
  night: "2026-12-23",
  handlers: workerHandlers(process.argv[2]!),
  prepare: async () => {},
  leaseMs: 2000,
  heartbeatMs: 200,
});
