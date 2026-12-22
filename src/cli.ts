// Command routing. See SPEC.md section 11.
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { findTirion } from "./agents/tirionWriter.ts";
import { loadConfig } from "./config.ts";
import { finishNight } from "./finish.ts";
import { killMutantJob } from "./jobs/killMutant.ts";
import { mutateUnitJob } from "./jobs/mutateUnit.ts";
import { rescoreUnitJob } from "./jobs/rescoreUnit.ts";
import { listNights, moneySpent, rankUnits, readJson, runNight } from "./night.ts";
import { countJobs, holderPid, jobLabel, openQueue } from "./queue.ts";
import { writeMorningReport } from "./report/morningReport.ts";
import { setupFork } from "./setupFork.ts";

export const HELP = `Graveyard Shift: mutation testing overnight.

Usage: node src/cli.ts <command> [options]

Commands:
  setup-fork                               Add the Sonar workflow to the fork's base branch, once
  plan                                     Print the ranked units and tonight's work; changes nothing
  night [--until HH:MM] [--budget-usd N]   Run (or resume) tonight's shift
  status                                   Queue counts, current job, money spent
  report [--night <date>]                  Rebuild the morning report
  help                                     Show this help

Options:
  -h, --help                               Show this help
`;

const COMMANDS: Record<string, ParseArgsOptionsConfig> = {
  "setup-fork": {},
  plan: {},
  night: { until: { type: "string" }, "budget-usd": { type: "string" } },
  status: {},
  report: { night: { type: "string" } },
};

export interface Output {
  out(text: string): void;
  err(text: string): void;
}

const consoleOutput: Output = {
  out: (text) => console.log(text),
  err: (text) => console.error(text),
};

function checkValues(values: Record<string, unknown>): void {
  const { until, night } = values;
  const budget = values["budget-usd"];
  if (typeof until === "string" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(until)) {
    throw new Error("--until must be a time as HH:MM");
  }
  if (typeof budget === "string" && !(Number.isFinite(Number(budget)) && Number(budget) > 0)) {
    throw new Error("--budget-usd must be a positive number");
  }
  if (typeof night === "string" && !/^\d{4}-\d{2}-\d{2}$/.test(night)) {
    throw new Error("--night must be a date as YYYY-MM-DD");
  }
}

async function night(rootDir: string, values: Record<string, unknown>, output: Output): Promise<void> {
  const config = loadConfig({ rootDir });
  // Better to stop now than to use up every mutant's attempts on a missing program.
  if (config.writer === "tirion" && !findTirion(config.env)) {
    throw new Error("cannot find tirion on PATH or in %LOCALAPPDATA%\\Programs\\tirion (or set writer to \"omega\")");
  }
  const stop = new AbortController();
  // A second Ctrl+C finds no listener and ends the process at once.
  const onSigint = () => {
    output.err("Stopping after the current job. Press Ctrl+C again to stop now.");
    stop.abort();
  };
  process.once("SIGINT", onSigint);
  try {
    await runNight({
      config,
      handlers: { "mutate-unit": mutateUnitJob(), "kill-mutant": killMutantJob(), "rescore-unit": rescoreUnitJob() },
      finish: finishNight,
      until: values.until as string | undefined,
      budgetUsd: values["budget-usd"] === undefined ? undefined : Number(values["budget-usd"]),
      signal: stop.signal,
      echo: (line) => output.out(line),
    });
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}

/** Reads the latest night's files; changes nothing. */
function status(rootDir: string, output: Output): void {
  const config = loadConfig({ rootDir });
  const runsDir = path.join(rootDir, "runs");
  const latest = listNights(runsDir).at(-1);
  if (latest === undefined) {
    output.out("No night has run yet.");
    return;
  }
  const nightDir = path.join(runsDir, latest);
  const queue = openQueue(nightDir);
  const lines = [`Night ${latest}`];
  for (const [kind, states] of Object.entries(countJobs(queue))) {
    lines.push(`  ${kind.padEnd(13)} ${Object.entries(states).map(([state, n]) => `${n} ${state}`).join(", ")}`);
  }
  const current = queue.list({ state: "leased" }).map((item) => {
    const stale = item.leaseExpiresAt! < Date.now() ? ", stale" : "";
    return `${jobLabel(item)} (pid ${holderPid(item)}${stale})`;
  });
  queue.close?.();
  lines.push(`Current job: ${current.join(", ") || "none"}`);
  lines.push(`Money spent: $${moneySpent(nightDir).toFixed(2)} of $${config.budgetUsd.toFixed(2)}`);
  output.out(lines.join("\n"));
}

/** Prints the ranking and what a night would do; writes nothing. */
async function plan(rootDir: string, output: Output): Promise<void> {
  const config = loadConfig({ rootDir });
  const targetDir = path.resolve(rootDir, config.target.dir);
  const { by, ranked, problem } = await rankUnits(config, targetDir);
  const lines = problem ? [`Cannot rank by SonarQube: ${problem}`] : [];
  if (by === "line count" && !existsSync(targetDir)) {
    lines.push(`The target is not cloned yet (${config.target.dir}), so line counts are unknown.`);
  }
  lines.push(`${ranked.length} units, ranked by ${by}:`);
  for (const { unit, priority, detail } of ranked) lines.push(`  ${priority.padEnd(7)} ${unit.name} (${detail})`);

  const runsDir = path.join(rootDir, "runs");
  const latest = listNights(runsDir).at(-1);
  const state = latest === undefined ? undefined : readJson<{ finishedAt?: number }>(path.join(runsDir, latest, "night.json"));
  if (state && state.finishedAt === undefined) {
    lines.push(`Night ${latest} is unfinished: "night" resumes it if its end time has not come.`);
  }
  lines.push(
    `Tonight: mutate each unit on ${config.target.nightBranchPrefix}<date>, then write a test for each survivor ` +
      `with the ${config.writer} writer until 45 minutes before ${config.until} or $${config.budgetUsd} is spent.`,
    `Then: rescore, push to ${config.github.owner}/${config.github.repo}, open a draft PR and write the report.`,
  );
  output.out(lines.join("\n"));
}

function report(rootDir: string, values: Record<string, unknown>, output: Output): void {
  const config = loadConfig({ rootDir });
  const runsDir = path.join(rootDir, "runs");
  const nights = listNights(runsDir);
  const chosen = (values.night as string | undefined) ?? nights.at(-1);
  if (chosen === undefined) throw new Error("No night has run yet");
  if (!nights.includes(chosen)) throw new Error(`There is no night ${chosen} in ${runsDir}`);
  const files = writeMorningReport(path.join(runsDir, chosen), config);
  output.out(`${files.markdown}\n${files.html}`);
}

async function fork(rootDir: string, output: Output): Promise<void> {
  const config = loadConfig({ rootDir });
  const added = await setupFork(config);
  if (added.length === 0) {
    output.out("The fork is already set up.");
    return;
  }
  output.out(
    `Added ${added.join(" and ")} to ${config.target.baseBranch}.\n` +
      "On GitHub, enable Actions on the fork and add the SONAR_TOKEN secret. " +
      "In SonarQube Cloud, turn Automatic Analysis off for the project.",
  );
}

/** Returns the process exit code: 0 ok, 1 failed, 2 usage error. */
export async function run(argv: string[], output: Output = consoleOutput, rootDir = process.cwd()): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || argv.includes("--help") || argv.includes("-h")) {
    output.out(HELP);
    return 0;
  }
  const options = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (options === undefined) {
    output.err(`Unknown command: ${command}\n\n${HELP}`);
    return 2;
  }
  let values: Record<string, unknown>;
  try {
    values = parseArgs({ args: rest, options, allowPositionals: false }).values;
    checkValues(values);
  } catch (error) {
    output.err(`${command}: ${(error as Error).message}`);
    return 2;
  }
  try {
    if (command === "night") await night(rootDir, values, output);
    else if (command === "status") status(rootDir, output);
    else if (command === "plan") await plan(rootDir, output);
    else if (command === "report") report(rootDir, values, output);
    else await fork(rootDir, output);
  } catch (error) {
    output.err(`${command}: ${(error as Error).message}`);
    return 1;
  }
  return 0;
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  process.exitCode = await run(process.argv.slice(2));
}
