// Command routing. See SPEC.md section 11.
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";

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

/** Returns the process exit code: 0 ok, 1 command not built, 2 usage error. */
export function run(argv: string[], output: Output = consoleOutput): number {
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
  try {
    checkValues(parseArgs({ args: rest, options, allowPositionals: false }).values);
  } catch (error) {
    output.err(`${command}: ${(error as Error).message}`);
    return 2;
  }
  output.err(`${command}: not built yet`);
  return 1;
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  process.exitCode = run(process.argv.slice(2));
}
