// Runs external commands: no shell, a timeout that kills the whole process tree, bounded output.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

export interface RunOptions {
  cwd: string;
  timeoutMs: number;
  /** Added to the process environment. */
  env?: Record<string, string | undefined>;
  /** Only this many characters are kept from the end of each output. */
  maxOutputChars?: number;
}

export interface RunResult {
  /** null when the process was ended by a signal. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** stdout and stderr in the order they arrived. */
  output: string;
  timedOut: boolean;
  durationMs: number;
}

const DEFAULT_MAX_OUTPUT = 20 * 1024 * 1024;
/** How long to wait for the pipes to close after the process has exited. */
const PIPE_GRACE_MS = 2000;

/** npm and npx are .cmd files on Windows, which need a shell. Run their scripts with node instead. */
export function resolveCommand(command: string, args: string[]): [string, string[]] {
  if (command === "node") return [process.execPath, args];
  if (process.platform === "win32" && (command === "npm" || command === "npx")) {
    const script = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", `${command}-cli.js`);
    if (!existsSync(script)) throw new Error(`Cannot find ${command}: ${script} does not exist`);
    return [process.execPath, [script, ...args]];
  }
  return [command, args];
}

/** Never handed to a child: model-written tests run in them. SPEC.md section 12. */
const WITHHELD = new Set(["FI_API_KEY", "FI_SECRET_KEY"]);

function childEnv(extra: RunOptions["env"]): NodeJS.ProcessEnv {
  const entries = Object.entries({ ...process.env, ...extra });
  // Windows variable names are not case-sensitive.
  return Object.fromEntries(entries.filter(([name]) => !WITHHELD.has(name.toUpperCase())));
}

/** taskkill by absolute path, so that nothing on PATH can stand in for it. */
export function taskkillPath(env: Record<string, string | undefined> = process.env): string {
  return path.win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync(taskkillPath(), ["/pid", String(child.pid), "/T", "/F"], { timeout: 10_000, windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL"); // the child leads its own process group
  } catch {
    child.kill("SIGKILL");
  }
}

/** Resolves for any exit code. Rejects only when the command cannot be started. */
export function runCommand(command: string, args: string[], options: RunOptions): Promise<RunResult> {
  const max = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT;
  const tail = (text: string) => (text.length > max ? text.slice(-max) : text);
  const [program, programArgs] = resolveCommand(command, args);
  const started = performance.now();

  return new Promise((resolve, reject) => {
    const child = spawn(program, programArgs, {
      cwd: options.cwd,
      env: childEnv(options.env),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let output = "";
    let timedOut = false;
    let grace: NodeJS.Timeout | undefined;

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout = tail(stdout + chunk);
      output = tail(output + chunk);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = tail(stderr + chunk);
      output = tail(output + chunk);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, options.timeoutMs);

    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`Cannot run ${command}: ${error.message}`));
    });
    // A grandchild can keep the pipes open after the command has exited.
    child.on("exit", () => {
      clearTimeout(timer);
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, PIPE_GRACE_MS);
    });
    child.on("close", (exitCode) => {
      clearTimeout(grace);
      resolve({ exitCode, stdout, stderr, output, timedOut, durationMs: Math.round(performance.now() - started) });
    });
  });
}
