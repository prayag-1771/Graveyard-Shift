// The git operations the crew needs. File paths are relative to the repository root.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { runCommand } from "./exec.ts";

const LOCAL_TIMEOUT_MS = 60_000;
const PUSH_TIMEOUT_MS = 5 * 60_000;

export interface StatusEntry {
  /** Porcelain v1 codes: state in the index and in the working tree ("?" for untracked). */
  index: string;
  worktree: string;
  path: string;
  /** The old path of a rename or copy. */
  origPath?: string;
}

export async function git(repo: string, args: string[], options: { timeoutMs?: number } = {}): Promise<string> {
  const result = await runCommand("git", ["--literal-pathspecs", ...args], {
    cwd: repo,
    timeoutMs: options.timeoutMs ?? LOCAL_TIMEOUT_MS,
    // Never wait for a password prompt that nobody will answer.
    env: { GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.timedOut) throw new Error(`git ${args[0]} timed out`);
  if (result.exitCode !== 0) {
    throw new Error(`git ${args[0]} failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`);
  }
  return result.stdout;
}

/** Parses `git status --porcelain=v1 -z`. */
export function parseStatus(text: string): StatusEntry[] {
  const fields = text.split("\0");
  const entries: StatusEntry[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    if (field === "") continue;
    const entry: StatusEntry = { index: field[0]!, worktree: field[1]!, path: field.slice(3) };
    // With -z, the old path of a rename or copy is the next field.
    if (/[RC]/.test(field.slice(0, 2))) entry.origPath = fields[++i]!;
    entries.push(entry);
  }
  return entries;
}

export async function status(repo: string): Promise<StatusEntry[]> {
  return parseStatus(await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
}

/** Every path that differs from HEAD, including both ends of a rename. */
export async function changedPaths(repo: string): Promise<string[]> {
  const entries = await status(repo);
  return [...new Set(entries.flatMap((e) => (e.origPath === undefined ? [e.path] : [e.path, e.origPath])))];
}

/** Deletes a file, a link or a folder. A link is removed itself; what it points to is never entered. */
function removePath(full: string): void {
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) return unlinkSync(full);
  for (const name of readdirSync(full)) removePath(path.join(full, name));
  rmdirSync(full);
}

/**
 * Deletes untracked paths inside the repository, each from the topmost folder or link that is all
 * new. The `keep` files and their folders stay. Returns what was removed.
 */
export async function removeUntracked(repo: string, files: string[], keep: Iterable<string>): Promise<string[]> {
  const kept = [...keep];
  const removed = new Set<string>();
  for (const file of files) {
    const parts = file.replace(/\/$/, "").split("/");
    if (path.isAbsolute(file) || parts.some((part) => part === ".." || part.toLowerCase() === ".git")) continue;
    for (let length = 1; length <= parts.length; length++) {
      const prefix = parts.slice(0, length).join("/");
      if (removed.has(prefix)) break;
      const full = path.join(repo, prefix);
      const stat = lstatSync(full, { throwIfNoEntry: false });
      if (!stat) break;
      if (!stat.isSymbolicLink() && length < parts.length) {
        if (kept.some((other) => other.startsWith(`${prefix}/`))) continue;
        if ((await git(repo, ["ls-files", "--", prefix])) !== "") continue;
      }
      removePath(full);
      removed.add(prefix);
      break;
    }
  }
  return [...removed];
}

/** Restores a file to HEAD, or deletes it when HEAD does not have it. */
export async function resetFile(repo: string, file: string): Promise<void> {
  const absolute = path.resolve(repo, file);
  const relative = path.relative(path.resolve(repo), absolute);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Not a file inside the repository: ${file}`);
  }
  const gitPath = relative.split(path.sep).join("/");
  if ((await git(repo, ["ls-tree", "--name-only", "HEAD", "--", gitPath])) !== "") {
    await git(repo, ["checkout", "HEAD", "--", gitPath]);
    return;
  }
  await git(repo, ["rm", "--cached", "--force", "--quiet", "--ignore-unmatch", "-r", "--", gitPath]);
  rmSync(absolute, { recursive: true, force: true });
}

/** Switches to the branch, creating it from `base` (default HEAD) when it does not exist. */
export async function checkoutBranch(repo: string, branch: string, base = "HEAD"): Promise<"reused" | "created"> {
  if ((await git(repo, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`])) !== "") {
    await git(repo, ["switch", branch]);
    return "reused";
  }
  await git(repo, ["switch", "--no-track", "-c", branch, base]);
  return "created";
}

/** Commits this one file, whatever else is staged. Returns the commit hash. */
export async function commitFile(repo: string, file: string, message: string): Promise<string> {
  await git(repo, ["add", "--", file]);
  await git(repo, ["commit", "--quiet", "-m", message, "--", file]);
  return (await git(repo, ["rev-parse", "HEAD"])).trim();
}

/** Lists the pattern in .git/info/exclude, which all worktrees share. */
export async function excludeFromGit(repo: string, pattern: string): Promise<void> {
  const file = path.resolve(repo, (await git(repo, ["rev-parse", "--git-path", "info/exclude"])).trim());
  // No await from here: two workers cannot both add the line.
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (text.split(/\r?\n/).includes(pattern)) return;
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${text === "" || text.endsWith("\n") ? "" : "\n"}${pattern}\n`);
}

/**
 * The newest commit whose message has this exact line, e.g. "Mutant-Id: <key>", in the history of
 * `refs` (default HEAD).
 */
export async function findCommitByTrailer(repo: string, trailer: string, ...refs: string[]): Promise<string | undefined> {
  const args = ["log", "-z", "--fixed-strings", `--grep=${trailer}`, "--format=%H%n%B", ...refs, "--"];
  const log = await git(repo, args);
  for (const record of log.split("\0")) {
    const [hash, ...message] = record.split(/\r?\n/);
    if (message.some((line) => line.trimEnd() === trailer)) return hash;
  }
  return undefined;
}

/** The values of every "<key>: <value>" line in the messages of `ref` and its history. */
export async function trailerValues(repo: string, ref: string, key: string): Promise<Set<string>> {
  const log = await git(repo, ["log", "--format=%B", "--end-of-options", ref, "--"]);
  const prefix = `${key}: `;
  const lines = log.split("\n").map((line) => line.trim());
  return new Set(lines.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length)));
}

export async function pushBranch(repo: string, branch: string, remote = "origin"): Promise<void> {
  await git(repo, ["push", "--set-upstream", remote, `refs/heads/${branch}:refs/heads/${branch}`], {
    timeoutMs: PUSH_TIMEOUT_MS,
  });
}
