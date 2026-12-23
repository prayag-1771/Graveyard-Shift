// Keeping the machine awake, warning about the lid, and noticing that it slept. SPEC.md section 22.
import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { formatTime, type NightLog } from "./log.ts";
import { runCommand } from "./tools/exec.ts";

const TICK_MS = 30_000;
/** A timer or a lease renewal further apart than this means the machine slept. */
export const SLEEP_GAP_MS = 2 * 60_000;

/** The part of a child process that is used; tests stand in for it. */
export interface AwakeChild {
  once(event: "spawn", listener: () => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "exit", listener: (code: number | null) => void): unknown;
  kill(): unknown;
  unref(): unknown;
}

/** How the machine is asked about and spoken to. Every part is replaced in tests. */
export interface System {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  /** Runs a command to its end, without a shell. */
  exec?: (command: string, args: string[]) => Promise<{ exitCode: number | null; output: string }>;
  spawn?: (command: string, args: string[], options: SpawnOptions) => AwakeChild;
  pid?: number;
}

export const execCommand: NonNullable<System["exec"]> = (command, args) =>
  runCommand(command, args, { cwd: process.cwd(), timeoutMs: 60_000 });

export const system32 = (program: string, env: System["env"] = process.env) =>
  path.win32.join(env.SystemRoot ?? "C:\\Windows", "System32", program);

/** ES_CONTINUOUS | ES_SYSTEM_REQUIRED, held for as long as the night's process lives. */
const powershellScript = (pid: number) =>
  [
    `$power = Add-Type -Name Power -Namespace Graveyard -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'`,
    "if ($power::SetThreadExecutionState([uint32]2147483649) -eq 0) { exit 1 }",
    `while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 30 }`,
  ].join("; ");

function onPath(program: string, env: System["env"] = process.env): boolean {
  return (env.PATH ?? "").split(path.delimiter).some((dir) => dir !== "" && existsSync(path.join(dir, program)));
}

/** The command that holds the machine awake until `pid` ends, or why there is none. */
function awakeCommand({ platform = process.platform, env, pid = process.pid }: System): [string, string[]] | string {
  if (platform === "win32") {
    const powershell = system32("WindowsPowerShell\\v1.0\\powershell.exe", env);
    return [powershell, ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", powershellScript(pid)]];
  }
  if (platform === "darwin") return ["caffeinate", ["-i", "-w", String(pid)]];
  if (platform !== "linux") return `nothing to use on ${platform}`;
  if (!onPath("systemd-inhibit", env)) return "systemd-inhibit is not on PATH";
  const wait = `while kill -0 ${pid} 2>/dev/null; do sleep 30; done`;
  return ["systemd-inhibit", ["--what=idle:sleep", "--who=graveyard-shift", "--why=the night is running", "sh", "-c", wait]];
}

/** Asks the system not to sleep when idle; the returned function lets go. Never throws. */
export function keepAwake(log: NightLog, system: System = {}): () => void {
  let released = false;
  const failed = (reason: string) => {
    if (!released) log.log("system", `could not keep the machine awake: ${reason}`);
    released = true;
  };
  const command = awakeCommand(system);
  if (typeof command === "string") {
    failed(command);
    return () => {};
  }
  let child: AwakeChild;
  try {
    child = (system.spawn ?? nodeSpawn)(command[0], command[1], { stdio: "ignore", windowsHide: true });
  } catch (error) {
    failed((error as Error).message);
    return () => {};
  }
  child.once("spawn", () => {
    if (!released) log.log("system", "keeping the machine awake while the night runs");
  });
  child.once("error", (error) => failed(error.message));
  // It only ends by itself when it could not do its work.
  child.once("exit", (code) => failed(`${path.win32.basename(command[0])} exited with code ${code}`));
  child.unref();
  return () => {
    released = true;
    child.kill();
  };
}

export const LID_WARNING =
  "closing the lid will put the machine to sleep; keep it open or set the lid to do nothing";

/**
 * The lid actions plugged in and on battery: 0 nothing, 1 sleep, 2 hibernate, 3 shut down. The
 * labels are translated by Windows, so only the two hex values are read; they come in that order.
 */
export function lidActions(powercfg: string): number[] {
  if (!/LIDACTION|5ca83367-6e45-459f-a27b-476b1d01c936/i.test(powercfg)) return [];
  return [...powercfg.matchAll(/:\s*0x([0-9a-f]{8})\s*$/gim)].slice(-2).map((match) => parseInt(match[1]!, 16));
}

/** The warning when closing the lid would stop the night. Only reads the setting. */
export async function lidWarning(system: System = {}): Promise<string | undefined> {
  const { platform = process.platform, env, exec = execCommand } = system;
  if (platform !== "win32") return undefined;
  try {
    // /q leaves out settings the machine hides, as some laptops do this one; /qh shows them.
    for (const query of ["/q", "/qh"]) {
      const run = await exec(system32("powercfg.exe", env), [query, "SCHEME_CURRENT", "SUB_BUTTONS", "LIDACTION"]);
      const actions = run.exitCode === 0 ? lidActions(run.output) : [];
      if (actions.length > 0) return actions.some((action) => action === 1 || action === 2) ? LID_WARNING : undefined;
    }
  } catch {
    // A warning that cannot be worked out is not given.
  }
  return undefined;
}

export interface Sleep {
  from: number;
  to: number;
}

/**
 * Timers do not fire while the machine sleeps, so two ticks far apart by the wall clock mean it
 * slept. The returned function looks once more and stops.
 */
export function watchSleep(slept: (sleep: Sleep) => void, now: () => number = Date.now): () => void {
  let last = now();
  const tick = () => {
    const at = now();
    if (at - last > SLEEP_GAP_MS) slept({ from: last, to: at });
    last = at;
  };
  const timer = setInterval(tick, TICK_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    tick();
  };
}

export function sleepMessage({ from, to }: Sleep): string {
  return `the machine slept from ${formatTime(new Date(from))} to ${formatTime(new Date(to))}`;
}

/**
 * The gaps between two events of one lease in the queue files: a leased job's lease is renewed
 * every 10 s. A lease that a later process expired, after a restart, shows a dead process instead.
 */
export function leaseGaps(nightDir: string, restarts: number[]): Sleep[] {
  if (!existsSync(nightDir)) return [];
  const gaps: Sleep[] = [];
  for (const name of readdirSync(nightDir).filter((file) => /^queue(-w\d+)?\.jsonl$/.test(file))) {
    const seen = new Map<string, number>();
    for (const line of readFileSync(path.join(nightDir, name), "utf8").split("\n")) {
      let event: { type?: string; at?: number; leaseId?: string; item?: { leaseId?: string } };
      try {
        event = JSON.parse(line);
      } catch {
        continue; // Torn, or still being written.
      }
      const lease = event?.leaseId ?? event?.item?.leaseId;
      const at = event?.at;
      if (lease === undefined || at === undefined) continue;
      const last = seen.get(lease);
      seen.set(lease, at);
      if (last === undefined || at - last <= SLEEP_GAP_MS) continue;
      if (event.type === "expired" && restarts.some((restart) => restart > last && restart <= at)) continue;
      gaps.push({ from: last, to: at });
    }
  }
  return gaps;
}

/** Overlapping finds are one sleep: it lies inside each of them, so the narrowest bounds are kept. */
export function mergeSleeps(sleeps: Sleep[]): Sleep[] {
  const merged: Sleep[] = [];
  for (const next of [...sleeps].sort((a, b) => a.from - b.from)) {
    const last = merged.at(-1);
    if (last && next.from < last.to) {
      last.from = next.from;
      last.to = Math.min(last.to, next.to);
    } else merged.push({ ...next });
  }
  return merged;
}
