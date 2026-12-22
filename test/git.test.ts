import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  changedPaths,
  checkoutBranch,
  commitFile,
  findCommitByTrailer,
  git,
  parseStatus,
  pushBranch,
  resetFile,
  status,
  trailerValues,
} from "../src/tools/git.ts";

// The developer's own git config (signing, hooks, line endings) must not change the results.
process.env.GIT_CONFIG_GLOBAL = path.join(tmpdir(), "graveyard-no-gitconfig");
process.env.GIT_CONFIG_NOSYSTEM = "1";

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "graveyard-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(repo: string, file: string, text: string): void {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
}

const read = (repo: string, file: string) => readFileSync(path.join(repo, file), "utf8");

async function tempRepo(t: TestContext): Promise<string> {
  const repo = tempDir(t);
  await git(repo, ["init", "--quiet", "--initial-branch=main"]);
  await git(repo, ["config", "user.name", "Night Crew"]);
  await git(repo, ["config", "user.email", "crew@example.invalid"]);
  write(repo, "src/a.js", "one\n");
  await commitFile(repo, "src/a.js", "first");
  return repo;
}

test("porcelain output is parsed, including renames and spaces", () => {
  assert.deepEqual(parseStatus(" M a b.js\0R  new.js\0old.js\0?? test/x.js\0"), [
    { index: " ", worktree: "M", path: "a b.js" },
    { index: "R", worktree: " ", path: "new.js", origPath: "old.js" },
    { index: "?", worktree: "?", path: "test/x.js" },
  ]);
  assert.deepEqual(parseStatus(""), []);
});

test("status and changed paths list modified, untracked and renamed files", async (t) => {
  const repo = await tempRepo(t);
  assert.deepEqual(await status(repo), []);
  await git(repo, ["mv", "src/a.js", "src/b.js"]);
  write(repo, "test/new dir/x.test.js", "x\n");
  assert.deepEqual((await changedPaths(repo)).sort(), ["src/a.js", "src/b.js", "test/new dir/x.test.js"]);
});

test("resetFile restores tracked files and deletes new ones", async (t) => {
  const repo = await tempRepo(t);
  write(repo, "src/a.js", "changed\n");
  write(repo, "test/untracked.test.js", "x\n");
  write(repo, "test/staged.test.js", "x\n");
  await git(repo, ["add", "test/staged.test.js"]);
  for (const file of ["src/a.js", path.join("test", "untracked.test.js"), "test/staged.test.js"]) {
    await resetFile(repo, file);
  }
  assert.equal(read(repo, "src/a.js"), "one\n");
  assert.equal(existsSync(path.join(repo, "test/untracked.test.js")), false);
  assert.deepEqual(await status(repo), []);
  await resetFile(repo, "test/never-existed.test.js");
  await assert.rejects(resetFile(repo, "../outside.js"), /inside the repository/);
  await assert.rejects(resetFile(repo, "."), /inside the repository/);
});

test("a branch is created once and reused after that", async (t) => {
  const repo = await tempRepo(t);
  assert.equal(await checkoutBranch(repo, "graveyard/night-2026-12-23", "main"), "created");
  await git(repo, ["switch", "main"]);
  assert.equal(await checkoutBranch(repo, "graveyard/night-2026-12-23", "main"), "reused");
  assert.equal((await git(repo, ["branch", "--show-current"])).trim(), "graveyard/night-2026-12-23");
});

test("commitFile commits one file only, and the trailer finds it again", async (t) => {
  const repo = await tempRepo(t);
  const trailer = "Mutant-Id: mutant:src/a.js:1:1:Regex:0a1b2c3d";
  write(repo, "test/a.graveyard.test.js", "test\n");
  write(repo, "other.js", "staged but not committed\n");
  await git(repo, ["add", "other.js"]);
  const hash = await commitFile(repo, "test/a.graveyard.test.js", `test(a): kill mutant\n\nthe bug\n\n${trailer}\n`);

  assert.equal((await git(repo, ["show", "--name-only", "--format=", "HEAD"])).trim(), "test/a.graveyard.test.js");
  assert.deepEqual(await changedPaths(repo), ["other.js"]);
  assert.equal(await findCommitByTrailer(repo, trailer), hash);
  // A trailer that is only a prefix of another is not a match.
  assert.equal(await findCommitByTrailer(repo, trailer.slice(0, -1)), undefined);
  assert.equal(await findCommitByTrailer(repo, "Mutant-Id: none"), undefined);
});

test("trailerValues reads every trailer in a branch's history, squash messages too", async (t) => {
  const repo = await tempRepo(t);
  const commit = (message: string) => git(repo, ["commit", "--quiet", "--allow-empty", "-m", message]);
  await commit("test: one\n\nMutant-Id: k1");
  await commit("Night (#3)\n\n* test: two\n\nMutant-Id: k2\n\n* test: three\n\nMutant-Id: k3\n\nnot a Mutant-Id: k4");
  await git(repo, ["switch", "--quiet", "-c", "night"]);
  await commit("test: unmerged\n\nMutant-Id: k5");
  assert.deepEqual([...(await trailerValues(repo, "main", "Mutant-Id"))].sort(), ["k1", "k2", "k3"]);
  assert.equal((await trailerValues(repo, "night", "Mutant-Id")).size, 4);
  await assert.rejects(trailerValues(repo, "--all", "Mutant-Id"), /git log failed/);
});

test("a branch can be pushed, and a failure carries git's message", async (t) => {
  const repo = await tempRepo(t);
  const remote = tempDir(t);
  await git(remote, ["init", "--quiet", "--bare"]);
  await git(repo, ["remote", "add", "origin", remote]);
  await checkoutBranch(repo, "graveyard/night-x");
  await pushBranch(repo, "graveyard/night-x");
  assert.equal(await git(remote, ["rev-parse", "graveyard/night-x"]), await git(repo, ["rev-parse", "HEAD"]));
  await assert.rejects(pushBranch(repo, "no-such-branch"), /git push failed/);
});
