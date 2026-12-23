// Command routing. See SPEC.md section 11.
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { ladderOf } from "./agents/ladder.ts";
import { findTirion } from "./agents/tirionWriter.ts";
import { keepAwake, lidWarning, type System } from "./awake.ts";
import { ConfigError, loadConfig, modelList, pathInside, selectUnits, type LoadedConfig } from "./config.ts";
import { DEFAULT_PORT, startDashboard } from "./dashboard/server.ts";
import { DiskError, freeSpace, type Statfs } from "./disk.ts";
import { finishNight } from "./finish.ts";
import { runAblation } from "./eval/ablation.ts";
import { sweepFlaky, SWEEP_RUNS } from "./eval/flakeSweep.ts";
import { writeResults } from "./eval/metrics.ts";
import { fleetViews, runFleet, writeFleetNight } from "./fleet.ts";
import { git } from "./tools/git.ts";
import { killMutantJob } from "./jobs/killMutant.ts";
import { mutateUnitJob } from "./jobs/mutateUnit.ts";
import { safeText } from "./log.ts";
import { rescoreUnitJob } from "./jobs/rescoreUnit.ts";
import { listNights, moneySpent, rankUnits, readJson, resumableNight, runNight, writeJson } from "./night.ts";
import { countJobs, holderPid, jobLabel, readQueueItems, unitOf } from "./queue.ts";
import { writeMorningReport } from "./report/morningReport.ts";
import { installSchedule, removeSchedule } from "./schedule.ts";
import { setupFork } from "./setupFork.ts";
import { LEDGER_NAME, LEDGER_NAME_RULE, ledgerPath } from "./state/ledger.ts";

export const HELP = `Graveyard Shift: mutation testing overnight.

Usage: node src/cli.ts <command> [options]

Commands:
  setup-fork [--force]                     Add the Sonar workflow to the fork's base branch, once
  plan                                     Print the ranked units and tonight's work; changes nothing
  night [--until HH:MM] [--budget-usd N]   Run (or resume) tonight's shift
  night --resume-only [--until HH:MM]      Resume an unfinished night inside its window, else exit
  schedule install --at HH:MM [--until HH:MM]
                                           Start a night every day, and resume one at logon
  schedule remove                          Undo schedule install
  status                                   Queue counts, current job, money spent
  report [--night <name>]                  Rebuild the morning report
  dashboard [--port N] [--night <name>]    Serve a live page on 127.0.0.1 (port 4321)
  eval [--night <name>]                    Flake sweep and metrics: metrics.json and results.md
  eval ablation [--sample N] [--seed N]    The same survivors with and without witness search
  help                                     Show this help

Options:
  --units <name,name>                      night, plan, status: only these units
  --night <name>                           night, plan, status, report: use runs/<name> and the branch
                                           graveyard/night-<name> instead of today's date
  --ledger <name>                          night, status, report: use state/<target>/<name>.jsonl
                                           instead of ledger.jsonl
  --config <path>                          Any command: load this config file instead of
                                           ./graveyard.config.json
  --force                                  setup-fork: rewrite the two files on the fork when they
                                           differ from the template
  -h, --help                               Show this help
`;

const CONFIG: ParseArgsOptionsConfig = { config: { type: "string" } };
const NIGHT: ParseArgsOptionsConfig = { ...CONFIG, night: { type: "string" } };
const UNITS: ParseArgsOptionsConfig = { ...NIGHT, units: { type: "string" } };
const LEDGER: ParseArgsOptionsConfig = { ledger: { type: "string" } };

const COMMANDS: Record<string, ParseArgsOptionsConfig> = {
  "setup-fork": { ...CONFIG, force: { type: "boolean" } },
  plan: UNITS,
  night: {
    ...UNITS,
    ...LEDGER,
    until: { type: "string" },
    "budget-usd": { type: "string" },
    "resume-only": { type: "boolean" },
  },
  "schedule install": { ...CONFIG, at: { type: "string" }, until: { type: "string" } },
  "schedule remove": {},
  eval: NIGHT,
  "eval ablation": { ...NIGHT, sample: { type: "string" }, seed: { type: "string" }, "budget-usd": { type: "string" } },
  status: { ...UNITS, ...LEDGER },
  report: { ...NIGHT, ...LEDGER },
  dashboard: { ...NIGHT, port: { type: "string" } },
};

export interface Output {
  out(text: string): void;
  err(text: string): void;
}

const MAX_LINE_CHARS = 5000;

/** Text whose lines are meant as lines. Each value in it must be one-line already, or come from `block`. */
function printLines(print: (line: string) => void, text: string): void {
  for (const line of text.split("\n")) print(safeText(line, MAX_LINE_CHARS));
}

const consoleOutput: Output = {
  out: (text) => printLines(console.log, text),
  err: (text) => printLines(console.error, text),
};

/** One output line per entry, whatever the values in an entry hold. */
const block = (lines: string[]) => lines.map((line) => safeText(line, MAX_LINE_CHARS)).join("\n");

function checkValues(values: Record<string, unknown>): void {
  const { until, night, units, config, ledger } = values;
  if (typeof ledger === "string" && !LEDGER_NAME.test(ledger)) throw new Error(LEDGER_NAME_RULE);
  const budget = values["budget-usd"];
  if (typeof until === "string" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(until)) {
    throw new Error("--until must be a time as HH:MM");
  }
  if (typeof values.at === "string" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(values.at)) {
    throw new Error("--at must be a time as HH:MM");
  }
  if (typeof budget === "string" && !(Number.isFinite(Number(budget)) && Number(budget) > 0)) {
    throw new Error("--budget-usd must be a positive number");
  }
  if (typeof night === "string" && !/^[\w-]+$/.test(night)) {
    throw new Error('--night may hold only letters, digits, "-" and "_"');
  }
  if (typeof units === "string" && unitNames(values)!.length === 0) {
    throw new Error("--units needs at least one unit name");
  }
  if (config === "") throw new Error("--config needs a path");
  for (const name of ["sample", "seed"]) {
    const value = values[name];
    if (typeof value === "string" && !/^[1-9]\d{0,8}$/.test(value)) throw new Error(`--${name} must be a positive integer`);
  }
  const { port } = values;
  if (typeof port === "string" && !(/^\d{1,5}$/.test(port) && Number(port) <= 65535)) {
    throw new Error("--port must be a number from 0 to 65535");
  }
}

function unitNames(values: Record<string, unknown>): string[] | undefined {
  return (values.units as string | undefined)
    ?.split(",")
    .map((name) => name.trim())
    .filter(Boolean);
}

/** The config named by --config, and the units named by --units, which must be in it. */
function load(rootDir: string, values: Record<string, unknown>): { config: LoadedConfig; units?: string[] } {
  const config = loadConfig({ rootDir, configPath: values.config as string | undefined });
  const units = unitNames(values);
  const all = fleetViews(config);
  if (units) selectUnits({ ...config, units: all.flatMap((view) => view.config.units) }, units);
  // The name is already limited to safe characters; runs/<name> could still be a link elsewhere.
  if (values.night !== undefined) pathInside(rootDir, path.join("runs", values.night as string), "--night");
  if (values.ledger !== undefined) {
    for (const view of all) ledgerPath(rootDir, view.name, values.ledger as string);
  }
  return { config, units };
}

async function freeLines(config: LoadedConfig, statfs?: Statfs): Promise<string[]> {
  const spaces = await freeSpace(config, statfs);
  return spaces.map(({ folder, drive, freeMb }) => `Free space for ${folder}: ${freeMb} MB on ${drive}`);
}

/** What the tests replace, so that they reach neither the machine's settings nor a real night. */
export interface Machine extends System {
  night?: typeof runNight;
}

async function night(
  rootDir: string,
  values: Record<string, unknown>,
  output: Output,
  statfs: Statfs | undefined,
  machine: Machine,
): Promise<void> {
  const { config, units } = load(rootDir, values);
  if (values["resume-only"] === true) {
    const until = (values.until as string | undefined) ?? config.until;
    const runsDir = path.join(rootDir, "runs");
    const found = resumableNight(runsDir, until, Date.now(), values.night as string | undefined);
    if ("why" in found) {
      output.out(block([`Nothing to resume: ${found.why}.`]));
      return;
    }
  }
  // Better to stop now than to use up every mutant's attempts on a missing program.
  const uses = [...ladderOf(config), ...modelList(config.models.triage)];
  if (uses.includes("tirion") && !findTirion(config.env)) {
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
    await (machine.night ?? (config.targets ? runFleet : runNight))({
      config,
      attend: async (log) => {
        const warning = await lidWarning(machine);
        if (warning) log.log("system", warning);
        return config.awake === false ? () => {} : keepAwake(log, machine);
      },
      handlers: { "mutate-unit": mutateUnitJob(), "kill-mutant": killMutantJob(), "rescore-unit": rescoreUnitJob() },
      finish: finishNight,
      statfs,
      night: values.night as string | undefined,
      ledger: values.ledger as string | undefined,
      units,
      until: values.until as string | undefined,
      budgetUsd: values["budget-usd"] === undefined ? undefined : Number(values["budget-usd"]),
      signal: stop.signal,
      echo: (line) => output.out(line),
    });
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}

/** Reads the latest or the named night's files; changes nothing. */
async function status(rootDir: string, values: Record<string, unknown>, output: Output, statfs?: Statfs): Promise<void> {
  const { config, units } = load(rootDir, values);
  const space = await freeLines(config, statfs);
  const runsDir = path.join(rootDir, "runs");
  const named = values.night as string | undefined;
  const chosen = named ?? listNights(runsDir).at(-1);
  if (chosen === undefined || !existsSync(path.join(runsDir, chosen))) {
    output.out(block([named === undefined ? "No night has run yet." : `Night ${named} has not run yet.`, ...space]));
    return;
  }
  const nightDir = path.join(runsDir, chosen);
  // A fleet's night keeps a folder per target.
  const fleet = isFleetNight(nightDir);
  const folders = fleet
    ? fleetViews(config).map((view) => ({ name: view.name, dir: path.join(nightDir, view.name) }))
    : [{ name: config.target.name, dir: nightDir }];
  const lines = [`Night ${chosen}`];
  const items = folders.flatMap(({ name, dir }) => {
    const own = readQueueItems(dir).filter((item) => !units || units.includes(unitOf(item).name));
    if (fleet) lines.push(`Target ${name}`);
    for (const [kind, states] of Object.entries(countJobs({ list: () => own }))) {
      lines.push(`  ${kind.padEnd(13)} ${Object.entries(states).map(([state, n]) => `${n} ${state}`).join(", ")}`);
    }
    return own;
  });
  const current = items.filter((item) => item.state === "leased").map((item) => {
    const stale = item.leaseExpiresAt! < Date.now() ? ", stale" : "";
    return `${jobLabel(item)} (pid ${holderPid(item)}${stale})`;
  });
  lines.push(`Current job: ${current.join(", ") || "none"}`);
  const spent = folders.reduce((sum, { dir }) => sum + moneySpent(dir), 0);
  lines.push(`Money spent: $${spent.toFixed(2)} of $${config.budgetUsd.toFixed(2)}`);
  lines.push(...space);
  output.out(block(lines));
}

const isFleetNight = (nightDir: string) =>
  readJson<{ order?: string[] }>(path.join(nightDir, "night.json"))?.order !== undefined;

/** One target's ranking and what tonight would do with it. */
async function targetPlan(config: LoadedConfig, units: string[] | undefined, night: string): Promise<string[]> {
  const targetDir = path.resolve(config.rootDir, config.target.dir);
  const { by, ranked, problem } = await rankUnits(units ? selectUnits(config, units) : config, targetDir);
  const lines = problem ? [`Cannot rank by SonarQube: ${problem}`] : [];
  if (by === "line count" && !existsSync(targetDir)) {
    lines.push(`The target is not cloned yet (${config.target.dir}), so line counts are unknown.`);
  }
  lines.push(`${ranked.length} units, ranked by ${by}:`);
  for (const { unit, priority, detail } of ranked) lines.push(`  ${priority.padEnd(7)} ${unit.name} (${detail})`);
  lines.push(
    `Tonight: mutate each unit that changed since its last scan on ${config.target.nightBranchPrefix}${night}, then write a test for each survivor ` +
      `with the ${ladderOf(config).join(", then ")} writer until 45 minutes before ${config.until} or $${config.budgetUsd} is spent.`,
    `Then: rescore, push to ${config.github.owner}/${config.github.repo}, open a draft PR and write the report.`,
  );
  return lines;
}

/** Prints what a night would do; writes nothing. */
async function plan(
  rootDir: string,
  values: Record<string, unknown>,
  output: Output,
  statfs: Statfs | undefined,
  machine: Machine,
): Promise<void> {
  const { config, units } = load(rootDir, values);
  const runsDir = path.join(rootDir, "runs");
  const named = values.night as string | undefined;
  const latest = named ?? listNights(runsDir).at(-1);
  const state = latest === undefined ? undefined : readJson<{ finishedAt?: number }>(path.join(runsDir, latest, "night.json"));
  const lines: string[] = [];
  if (state && state.finishedAt === undefined) {
    lines.push(`Night ${latest} is unfinished: "night" resumes it if its end time has not come.`);
  }
  if (config.targets) {
    lines.push("The window and budget are split by weight; what one target does not use goes to the next.");
  }
  for (const view of fleetViews(config)) {
    const own = units?.filter((name) => view.config.units.some((unit) => unit.name === name));
    if (own?.length === 0) continue;
    if (config.targets) lines.push(`Target ${view.name} (weight ${view.weight})`);
    lines.push(...(await targetPlan(view.config, own, named ?? "<date>")));
  }
  lines.push(...(await freeLines(config, statfs)));
  const warning = await lidWarning(machine);
  if (warning) lines.push(warning);
  output.out(block(lines));
}

async function schedule(
  action: "install" | "remove",
  rootDir: string,
  values: Record<string, unknown>,
  output: Output,
  machine: Machine,
): Promise<void> {
  if (action === "remove") return output.out(block(await removeSchedule(machine)));
  const { config } = load(rootDir, values);
  const request = {
    rootDir: path.resolve(rootDir),
    at: values.at as string,
    until: (values.until as string | undefined) ?? config.until,
    config: values.config as string | undefined,
  };
  output.out(block(await installSchedule(request, machine)));
}

function report(rootDir: string, values: Record<string, unknown>, output: Output): void {
  const { config } = load(rootDir, values);
  const runsDir = path.join(rootDir, "runs");
  const chosen = (values.night as string | undefined) ?? listNights(runsDir).at(-1);
  if (chosen === undefined) throw new Error("No night has run yet");
  if (!existsSync(path.join(runsDir, chosen))) throw new Error(`There is no night ${chosen} in ${runsDir}`);
  const nightDir = path.join(runsDir, chosen);
  const write = isFleetNight(nightDir) ? writeFleetNight : writeMorningReport;
  const files = write(nightDir, config);
  output.out(block([files.markdown, files.html]));
}

/** The night eval is about, and its folder of each target. */
function evaluated(rootDir: string, values: Record<string, unknown>) {
  const { config } = load(rootDir, values);
  const runsDir = path.join(rootDir, "runs");
  const night = (values.night as string | undefined) ?? listNights(runsDir).at(-1);
  if (night === undefined) throw new Error("No night has run yet");
  const nightDir = path.join(runsDir, night);
  if (!existsSync(nightDir)) throw new Error(`There is no night ${night} in ${runsDir}`);
  const fleet = isFleetNight(nightDir);
  const folders = fleet
    ? fleetViews(config)
        .map((view) => ({ name: view.name, dir: path.join(nightDir, view.name), config: view.config }))
        .filter((folder) => existsSync(folder.dir))
    : [{ dir: nightDir, config }];
  return { config, night, nightDir, folders, fleet };
}

async function evaluate(rootDir: string, values: Record<string, unknown>, output: Output): Promise<void> {
  const { config, night, nightDir, folders, fleet } = evaluated(rootDir, values);
  for (const folder of folders) {
    const { target } = folder.config;
    const targetDir = path.resolve(rootDir, target.dir);
    if (!existsSync(path.join(targetDir, ".git"))) {
      output.out(block([`No flake sweep: the target is not cloned (${target.dir}).`]));
      continue;
    }
    const branch = `${target.nightBranchPrefix}${night}`;
    const exists = (await git(targetDir, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`])) !== "";
    const ref = exists ? branch : "HEAD";
    output.out(block([`Running each graveyard test file ${SWEEP_RUNS} times per environment on ${ref}...`]));
    const swept = await sweepFlaky({ config: folder.config, ref });
    writeJson(path.join(folder.dir, "flake.json"), swept);
    output.out(block([`${swept.files.length} file(s), ${swept.flaky.length} flaky test(s).`]));
  }
  const files = writeResults(nightDir, folders);
  const report = (fleet ? writeFleetNight : writeMorningReport)(nightDir, config);
  output.out(block([files.metrics, files.results, report.markdown]));
}

async function ablation(rootDir: string, values: Record<string, unknown>, output: Output, statfs?: Statfs): Promise<void> {
  const { config, night, nightDir, folders } = evaluated(rootDir, values);
  if (ladderOf(config)[0] === "tirion" && !findTirion(config.env)) throw new Error("cannot find tirion");
  const stop = new AbortController();
  const onSigint = () => stop.abort();
  process.once("SIGINT", onSigint);
  try {
    const result = await runAblation({
      config,
      night,
      nightDir,
      folders,
      sample: Number(values.sample ?? 20),
      seed: Number(values.seed ?? 1),
      budgetUsd: values["budget-usd"] === undefined ? undefined : Number(values["budget-usd"]),
      statfs,
      signal: stop.signal,
      echo: (line) => output.out(line),
    });
    const files = writeResults(nightDir, folders);
    output.out(block([`${result.runs.length} of ${result.sample} mutant(s) ran both ways.`, files.results]));
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}

/** Serves until Ctrl+C. It only reads, so it can run beside a night. */
async function dashboard(
  rootDir: string,
  values: Record<string, unknown>,
  output: Output,
  statfs?: Statfs,
  signal?: AbortSignal,
): Promise<void> {
  const { config } = load(rootDir, values);
  const named = values.night as string | undefined;
  if (named !== undefined && !existsSync(path.join(rootDir, "runs", named))) {
    throw new Error(`There is no night ${named} in ${path.join(rootDir, "runs")}`);
  }
  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  const server = await startDashboard({ config, night: named, port, statfs });
  output.out(`Dashboard: ${server.url} (Ctrl+C to stop)`);
  const stop = new AbortController();
  const onSigint = () => stop.abort();
  process.once("SIGINT", onSigint);
  const stopped = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  try {
    if (!stopped.aborted) await new Promise((resolve) => stopped.addEventListener("abort", resolve, { once: true }));
  } finally {
    process.removeListener("SIGINT", onSigint);
    await server.close();
  }
}

async function fork(rootDir: string, values: Record<string, unknown>, output: Output): Promise<void> {
  const { config } = load(rootDir, values);
  const force = values.force === true;
  for (const view of fleetViews(config)) {
    const prefix = config.targets ? `${view.name}: ` : "";
    const written = await setupFork(view.config, { force });
    if (written.length === 0) {
      output.out(
        block([
          prefix +
            (force
              ? "The fork's files already match the template."
              : "The fork is already set up. Use --force to rewrite files that differ from the template."),
        ]),
      );
      continue;
    }
    output.out(
      block([
        `${prefix}Wrote ${written.join(" and ")} to ${view.config.target.baseBranch}.`,
        "On GitHub, enable Actions on the fork and add the SONAR_TOKEN secret. " +
          "In SonarQube Cloud, turn Automatic Analysis off for the project.",
      ]),
    );
  }
}

/** Returns the process exit code: 0 ok, 1 failed, 2 usage error, 3 not enough disk space. */
export async function run(
  argv: string[],
  output: Output = consoleOutput,
  rootDir = process.cwd(),
  statfs?: Statfs,
  /** Stops the dashboard, as Ctrl+C does. */
  signal?: AbortSignal,
  machine: Machine = {},
): Promise<number> {
  let [command, ...rest] = argv;
  if (command === undefined || command === "help" || argv.includes("--help") || argv.includes("-h")) {
    output.out(HELP);
    return 0;
  }
  if (command === "eval" && rest[0] === "ablation") {
    command = "eval ablation";
    rest = rest.slice(1);
  }
  if (command === "schedule") {
    command = `schedule ${rest[0] ?? ""}`.trim();
    rest = rest.slice(1);
  }
  const options = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (options === undefined) {
    output.err(`Unknown command: ${safeText(command)}\n\n${HELP}`);
    return 2;
  }
  let values: Record<string, unknown>;
  try {
    values = parseArgs({ args: rest, options, allowPositionals: false }).values;
    checkValues(values);
    if (command === "schedule install" && values.at === undefined) throw new Error("--at HH:MM is needed");
  } catch (error) {
    // The parser's message quotes the argument it rejects.
    output.err(`${command}: ${safeText((error as Error).message)}`);
    return 2;
  }
  try {
    if (command === "night") await night(rootDir, values, output, statfs, machine);
    else if (command === "schedule install") await schedule("install", rootDir, values, output, machine);
    else if (command === "schedule remove") await schedule("remove", rootDir, values, output, machine);
    else if (command === "status") await status(rootDir, values, output, statfs);
    else if (command === "plan") await plan(rootDir, values, output, statfs, machine);
    else if (command === "report") report(rootDir, values, output);
    else if (command === "eval") await evaluate(rootDir, values, output);
    else if (command === "eval ablation") await ablation(rootDir, values, output, statfs);
    else if (command === "dashboard") await dashboard(rootDir, values, output, statfs, signal);
    else await fork(rootDir, values, output);
  } catch (error) {
    // A ConfigError lists one problem per line, with its values made safe where it is built.
    const { message } = error as Error;
    output.err(`${command}: ${error instanceof ConfigError ? message : safeText(message, MAX_LINE_CHARS)}`);
    return error instanceof DiskError ? 3 : 1;
  }
  return 0;
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  process.exitCode = await run(process.argv.slice(2));
}
