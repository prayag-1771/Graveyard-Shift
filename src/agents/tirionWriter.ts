// Tirion, run as a command-line subagent, writes the test. See SPEC.md section 10.
import { statSync } from "node:fs";
import path from "node:path";
import { CommandSubagentRunner, createShellSubagentProfile, LocalSandbox } from "@future-agi/omega-core";
import type { Env, TirionConfig } from "../config.ts";
import { AllowanceError, allowanceReset } from "./allowance.ts";
import type { WriteRequest } from "./omegaWriter.ts";
import { OutageError, outageInText } from "./outage.ts";
import { delayFromText, RateLimitError } from "./rateLimit.ts";

const TIMEOUT_MS = 600_000;
/** Tirion's exit code when its provider stayed unreachable after retrying. */
const EXIT_CONNECTION_LOST = 75;
const STDERR_CHARS = 1000;
const PASSED_THROUGH = [
  ...["PATH", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TIRION_HOME"],
  ...["TIRION_BUILD_PROVIDER_PROFILE", "TIRION_BUILD_BASE_MODEL", "TIRION_REASONING_EFFORT"],
  ...["TIRION_VORTEX_TOKEN", "TIRION_VORTEX_CLOUD", "TIRION_VORTEX_ORGANIZATION", "TIRION_VORTEX_PROJECT"],
];

export interface TirionOptions {
  /** Defaults to the tirion executable found by findTirion. */
  command?: string;
  /** Put before Tirion's own arguments, for a stand-in that is a script. */
  commandArgs?: string[];
  timeoutMs?: number;
}

export interface TirionRun {
  sessionId: string;
  /** "completed", or "incomplete" when Tirion stopped early (the test may still be good). */
  status: string;
  finalText: string;
  usage: unknown;
}

/** An environment variable; Windows names are not case-sensitive, and PATH is often "Path" there. */
function variable(env: Env, name: string): string | undefined {
  if (env[name] !== undefined || process.platform !== "win32") return env[name];
  return Object.entries(env).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1];
}

/** The tirion executable on PATH, or in %LOCALAPPDATA%\Programs\tirion on Windows. */
export function findTirion(env: Env): string | undefined {
  const windows = process.platform === "win32";
  const dirs = (variable(env, "PATH") ?? "").split(path.delimiter).filter((dir) => path.isAbsolute(dir));
  const localAppData = variable(env, "LOCALAPPDATA");
  if (windows && localAppData) dirs.push(path.join(localAppData, "Programs", "tirion"));
  const name = windows ? "tirion.exe" : "tirion";
  return dirs
    .map((dir) => path.join(dir, name))
    .find((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
}

/**
 * Only what Tirion needs. Vortex is optional (not every SonarQube plan has it), so its variables
 * are passed only when the user set them; Tirion runs without it when it is unavailable.
 * The config names the model where the environment does not, as in a scheduled night.
 */
export function tirionEnv(env: Env, tirion: TirionConfig = {}): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of PASSED_THROUGH) {
    const value = variable(env, name);
    if (value) result[name] = value;
  }
  if (tirion.providerProfile) result.TIRION_BUILD_PROVIDER_PROFILE ??= tirion.providerProfile;
  if (tirion.baseModel) result.TIRION_BUILD_BASE_MODEL ??= tirion.baseModel;
  return result;
}

interface ResultJson {
  final_text?: string | null;
  outcome?: { status?: string; reason?: string };
  session_id?: string | null;
  usage?: unknown;
  error?: unknown;
}

function parseResult(stdout: string): ResultJson | undefined {
  const text = stdout.trim();
  for (const candidate of [text, text.slice(text.lastIndexOf("\n") + 1)]) {
    try {
      const value: unknown = JSON.parse(candidate);
      if (typeof value === "object" && value !== null) return value as ResultJson;
    } catch {
      // Not this one.
    }
  }
  return undefined;
}

/** What a run cost: the estimate, and the part of it that a subscription covered. */
export interface TirionCost {
  estimatedUsd: number;
  coveredUsd: number;
}

/** Missing or unusable fields count as 0. */
export function tirionCost(usage: unknown): TirionCost {
  const turn = (usage as { turn?: Record<string, unknown> } | null | undefined)?.turn;
  const dollars = (value: unknown) => (typeof value === "number" && value > 0 ? value / 1e6 : 0);
  return {
    estimatedUsd: dollars(turn?.estimated_usd_micros),
    coveredUsd: dollars(turn?.subscription_covered_usd_micros),
  };
}

export type TirionRunOptions = TirionOptions & {
  onSession?: (sessionId: string) => void;
  onCost?: (cost: TirionCost) => void;
  /** The night's clock, for an allowance that gives no time; defaults to Date.now. */
  now?: () => number;
};

type TirionSettings = { env: Env; tirion?: TirionConfig };

const WRITER_ARGS = [
  ...["--mode", "build", "--access", "workspace"],
  ...["--prompt-permission-mode", "auto-approve-ask", "--format", "result-json"],
  ...["--timeout", "540", "--max-model-requests", "25"],
];
/** Ask mode reads and answers; it changes nothing. */
const ASK_ARGS = ["--mode", "ask", "--access", "workspace", "--format", "result-json"];

export function tirionWriter(request: WriteRequest, config: TirionSettings, options: TirionRunOptions = {}): Promise<TirionRun> {
  return runTirion(request, WRITER_ARGS, config, options);
}

/** A question answered without changing anything: triage and test review. */
export function tirionAsk(
  request: { task: string; targetDir: string },
  config: TirionSettings,
  options: TirionRunOptions = {},
): Promise<TirionRun> {
  return runTirion(request, ASK_ARGS, config, options);
}

async function runTirion(
  request: { task: string; targetDir: string },
  modeArgs: string[],
  config: TirionSettings,
  options: TirionRunOptions,
): Promise<TirionRun> {
  const command = options.command ?? findTirion(config.env);
  if (command === undefined) throw new Error("Cannot find tirion on PATH or in %LOCALAPPDATA%\\Programs\\tirion");
  const profile = createShellSubagentProfile({
    command,
    args: [
      ...(options.commandArgs ?? []),
      ...["--cd", request.targetDir, "--prompt", "-"],
      ...modeArgs,
    ],
    env: tirionEnv(config.env, config.tirion),
    timeoutMs: options.timeoutMs ?? TIMEOUT_MS,
  });
  const sandbox = new LocalSandbox({
    mode: "local",
    root: request.targetDir,
    inheritEnv: false,
    // TEMP stays the one passed in, not a directory of the sandbox's own.
    tempDirectory: "shared",
  });
  const run = await new CommandSubagentRunner().run({ task: request.task, profile, sandbox });

  const result = parseResult(run.stdout);
  const sessionId = result?.session_id ?? "";
  if (sessionId) options.onSession?.(sessionId);
  // Before any failure is thrown: a run that failed cost money too.
  options.onCost?.(tirionCost(result?.usage));
  const status = result?.outcome?.status;
  const error = result?.error ? JSON.stringify(result.error) : "";
  const stderr = run.stderr.trim().slice(-STDERR_CHARS);
  const now = (options.now ?? Date.now)();
  const reset = allowanceReset(`${error}\n${stderr}`, now);
  // An incomplete run is good enough to verify, unless its own error says the provider cut it off.
  const cutOff = reset !== undefined || delayFromText(error) !== undefined || outageInText(error);
  const done = status === "completed" && run.exitCode === 0;
  if (!run.timedOut && (done || (status === "incomplete" && !cutOff))) {
    return { sessionId, status: status!, finalText: result?.final_text ?? "", usage: result?.usage };
  }
  if (reset !== undefined) throw new AllowanceError(reset, now);
  const reported = `${error}\n${stderr}`;
  const delay = delayFromText(reported);
  // The cause keeps the provider's words, which say whether a daily quota ran out.
  if (delay !== undefined) throw new RateLimitError("tirion", delay, { cause: new Error(reported) });
  if (run.exitCode === EXIT_CONNECTION_LOST || outageInText(reported)) throw new OutageError("tirion");
  if (run.timedOut) throw new Error(`tirion timed out after ${Math.ceil(run.timeoutMs / 1000)} s`);
  throw new Error(`tirion failed (exit ${run.exitCode}, ${status ?? "no result"}): ${error || stderr}`);
}
