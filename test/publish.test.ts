// The Sonar and GitHub clients, the ranking, step 4 of the night and setup-fork. No network: fetch is stubbed.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { run } from "../src/cli.ts";
import { finishNight } from "../src/finish.ts";
import { rescoreUnitJob } from "../src/jobs/rescoreUnit.ts";
import { createNightLog } from "../src/log.ts";
import { rankUnits, runNight, type NightContext } from "../src/night.ts";
import { enqueueRescoreUnit, openQueue } from "../src/queue.ts";
import { setupFork } from "../src/setupFork.ts";
import { git } from "../src/tools/git.ts";
import { GitHubClient, githubToken, repoSlug } from "../src/tools/github.ts";
import { rankBySonar, SonarClient, sonarBaseUrl } from "../src/tools/sonar.ts";
import { makeProject, projectConfig } from "./fixtures/night-project.ts";

// The test repositories commit without depending on this machine's git settings.
for (const role of ["AUTHOR", "COMMITTER"]) {
  process.env[`GIT_${role}_NAME`] = "Night Crew";
  process.env[`GIT_${role}_EMAIL`] = "crew@example.invalid";
}

interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: any;
}

/** A fetch that records each call and answers with `respond`'s JSON, or its Response. */
function stub(respond: (call: Call) => unknown) {
  const calls: Call[] = [];
  const fetch = async (input: unknown, init: RequestInit = {}) => {
    const call: Call = {
      method: init.method ?? "GET",
      url: new URL(String(input)),
      headers: (init.headers ?? {}) as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const answer = respond(call);
    // A body can only be read once, so a repeated answer is copied.
    return answer instanceof Response ? answer.clone() : Response.json(answer);
  };
  return { calls, fetch: fetch as typeof globalThis.fetch };
}

const component = (file: string, complexity: number, coverage?: number) => ({
  path: file,
  measures: [
    { metric: "cognitive_complexity", value: String(complexity) },
    ...(coverage === undefined ? [] : [{ metric: "coverage", value: String(coverage) }]),
    { metric: "ncloc", value: "10" },
  ],
});

const unit = (name: string) => ({ name, source: `src/${name}.js`, tests: [`test/${name}.test.js`] });

function project(t: TestContext, names: string[]): string {
  const dir = makeProject(names);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test("Sonar file measures are read page by page with the token", async () => {
  const { calls, fetch } = stub(({ url }) => ({
    paging: { total: 501 },
    components: [url.searchParams.get("p") === "1" ? component("src/a.js", 7, 50) : component("src/b.js", 3)],
  }));
  const measures = await new SonarClient({ cloud: "us", token: "t0ken", fetch }).fileMeasures("org_repo");
  assert.deepEqual([...measures], [
    ["src/a.js", { complexity: 7, coverage: 50, ncloc: 10 }],
    ["src/b.js", { complexity: 3, coverage: 0, ncloc: 10 }],
  ]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.url.origin, "https://sonarqube.us");
  assert.equal(calls[0]!.url.pathname, "/api/measures/component_tree");
  assert.equal(calls[0]!.url.searchParams.get("component"), "org_repo");
  assert.equal(calls[0]!.url.searchParams.get("metricKeys"), "cognitive_complexity,coverage,ncloc");
  assert.equal(calls[0]!.url.searchParams.get("qualifiers"), "FIL");
  assert.equal(calls[0]!.url.searchParams.get("ps"), "500");
  assert.equal(calls[0]!.headers.authorization, "Bearer t0ken");
  assert.equal(sonarBaseUrl("eu"), "https://sonarcloud.io");
});

test("the quality gate of a pull request is passed, failed or pending", async () => {
  const gate = (answer: unknown) => new SonarClient({ cloud: "eu", token: "t", fetch: stub(() => answer).fetch }).qualityGate("k", 3);
  assert.deepEqual(await gate({ projectStatus: { status: "OK" } }), { status: "passed", failures: [] });
  const conditions = [
    { status: "ERROR", metricKey: "new_coverage", actualValue: "10", errorThreshold: "80" },
    { status: "OK", metricKey: "new_violations" },
  ];
  assert.deepEqual(await gate({ projectStatus: { status: "ERROR", conditions } }), {
    status: "failed",
    failures: ["new_coverage is 10 (limit 80)"],
  });
  assert.equal((await gate({ projectStatus: { status: "NONE" } })).status, "pending");
  assert.equal((await gate(new Response("unknown pull request", { status: 404 }))).status, "pending");
  await assert.rejects(gate(new Response("no", { status: 401 })), /HTTP 401 no/);
});

test("units are ranked by complexity and missing coverage", () => {
  const units = ["a", "b", "c", "d", "e"].map(unit);
  const measures = new Map(
    // Scores: a 10, b 10*2=20, c 15*1.2=18, d 1; e is unknown to SonarQube.
    ([["a", 10, 100], ["b", 10, 0], ["c", 15, 80], ["d", 1, 100]] as const).map(
      ([name, complexity, coverage]) => [`src/${name}.js`, { complexity, coverage, ncloc: 1 }],
    ),
  );
  assert.deepEqual(
    rankBySonar(units, measures).map((r) => [r.unit.name, r.priority]),
    [["b", "high"], ["c", "normal"], ["a", "normal"], ["d", "normal"], ["e", "low"]],
  );
});

test("without usable Sonar measures the ranking falls back to line count and says why", async (t) => {
  const dir = project(t, ["a"]);
  const config = projectConfig(dir);
  config.env = { SONAR_TOKEN: "t" };
  const broken = await rankUnits(config, dir, stub(() => new Response("down", { status: 500 })).fetch);
  assert.equal(broken.by, "line count");
  assert.match(broken.problem!, /HTTP 500/);
  const empty = await rankUnits(config, dir, stub(() => ({ paging: { total: 0 }, components: [] })).fetch);
  assert.match(empty.problem!, /no measures for the units/);
});

test("a night ranks its units with Sonar and keeps the measures for the report", async (t) => {
  const dir = project(t, ["a", "b"]);
  const config = projectConfig(dir);
  config.env = { SONAR_TOKEN: "t" };
  const { calls, fetch } = stub(() => ({
    paging: { total: 2 },
    components: [component("src/a.js", 1, 100), component("src/b.js", 30, 0)],
  }));
  const ran: string[] = [];
  const now = new Date(2026, 11, 23, 1, 0).getTime();
  const options = {
    config,
    fetch,
    now: () => now,
    until: "08:30",
    prepare: async () => {},
    handlers: { "mutate-unit": async (item: { payload: any }) => void ran.push(item.payload.unit.name) },
  };
  await runNight(options);
  const nightDir = path.join(dir, "runs", "2026-12-23");
  assert.deepEqual(ran, ["b", "a"]);
  assert.match(readFileSync(path.join(nightDir, "night-shift.log"), "utf8"), /ranked 2 units \(sonar\)/);
  assert.equal(JSON.parse(readFileSync(path.join(nightDir, "sonar.json"), "utf8"))["src/b.js"].complexity, 30);

  // Everything is queued already, so a restart does not ask SonarQube again.
  await runNight(options);
  assert.equal(calls.length, 1);
});

test("the GitHub client finds, opens a draft and marks it ready", async () => {
  const pull = { number: 4, html_url: "https://github.com/me/repo/pull/4", node_id: "PR_4", draft: true };
  const { calls, fetch } = stub(({ method, url }) =>
    url.pathname === "/graphql" ? { data: {} } : method === "GET" ? [] : pull,
  );
  const client = new GitHubClient({ owner: "me", repo: "repo", upstream: "https://github.com/them/repo.git", token: "gh-t", fetch });
  assert.equal(await client.findPullRequest("graveyard/night-x", "dev"), undefined);
  const created = await client.createDraft({ branch: "graveyard/night-x", base: "dev", title: "t", body: "b" });
  assert.deepEqual(created, { number: 4, url: pull.html_url, nodeId: "PR_4", draft: true });
  await client.markReady(created);

  const [find, create, ready] = calls;
  assert.equal(find!.url.pathname, "/repos/me/repo/pulls");
  assert.equal(find!.url.searchParams.get("head"), "me:graveyard/night-x");
  assert.equal(find!.url.searchParams.get("base"), "dev");
  assert.equal(find!.headers.authorization, "Bearer gh-t");
  assert.deepEqual(create!.body, { head: "graveyard/night-x", base: "dev", title: "t", body: "b", draft: true });
  assert.match(ready!.body.query, /markPullRequestReadyForReview/);
  assert.deepEqual(ready!.body.variables, { id: "PR_4" });

  const refused = stub(() => ({ errors: [{ message: "not allowed" }] }));
  const other = new GitHubClient({ owner: "me", repo: "repo", upstream: "x", token: "t", fetch: refused.fetch });
  await assert.rejects(other.markReady(created), /not allowed/);
  const failing = stub(() => new Response("nope", { status: 422 }));
  const third = new GitHubClient({ owner: "me", repo: "repo", upstream: "x", token: "t", fetch: failing.fetch });
  await assert.rejects(third.createDraft({ branch: "b", base: "dev", title: "t", body: "" }), /HTTP 422 nope/);
});

test("GitHub is never pointed at the upstream repository", async () => {
  assert.throws(
    () => new GitHubClient({ owner: "IamKun", repo: "dayjs", upstream: "https://github.com/iamkun/dayjs.git", token: "t" }),
    /only opened on the fork/,
  );
  assert.equal(repoSlug("git@github.com:Me/Repo.git"), "me/repo");
  assert.equal(repoSlug("C:\\some\\dir"), undefined);
  assert.equal(repoSlug("https://github.com/me/repo/"), "me/repo");
  assert.equal(repoSlug("https://github.com/me/repo.git/"), "me/repo");
  for (const url of ["https://github.com/me", "https://github.com/me/repo/tree", "https://github.community/me/repo"]) {
    assert.equal(repoSlug(url), undefined, url);
  }
  assert.equal(await githubToken({ GITHUB_TOKEN: "from-env" }), "from-env");
});

/** A bare repository standing for the fork, with one commit on dev. */
async function makeFork(dir: string): Promise<string> {
  const seed = path.join(dir, "seed");
  mkdirSync(seed);
  await git(seed, ["init", "--quiet", "--initial-branch=dev"]);
  writeFileSync(path.join(seed, "README.md"), "fork\n");
  await git(seed, ["add", "."]);
  await git(seed, ["commit", "--quiet", "-m", "first"]);
  const fork = path.join(dir, "fork.git");
  await git(dir, ["clone", "--quiet", "--bare", seed, fork]);
  return fork;
}

async function publishSetup(t: TestContext, commit = true) {
  const dir = project(t, ["math"]);
  const fork = await makeFork(dir);
  const config = projectConfig(dir);
  config.target = { ...config.target, repo: fork, baseBranch: "dev" };
  config.env = { GITHUB_TOKEN: "gh-secret", SONAR_TOKEN: "sonar-secret" };
  const targetDir = path.join(dir, "work", "target");
  await git(dir, ["clone", "--quiet", fork, targetDir]);
  const branch = "graveyard/night-2026-12-23";
  await git(targetDir, ["switch", "--quiet", "-c", branch]);
  if (commit) {
    writeFileSync(path.join(targetDir, "a.graveyard.test.js"), "test\n");
    await git(targetDir, ["add", "."]);
    await git(targetDir, ["commit", "--quiet", "-m", "test: kill"]);
  }
  const nightDir = path.join(dir, "runs", "2026-12-23");
  const api = (gate: unknown) =>
    stub(({ method, url }) => {
      if (url.host === "sonarcloud.io") return gate;
      if (url.pathname === "/graphql") return { data: {} };
      const pull = { number: 3, html_url: "https://github.com/prayag-1771/dayjs/pull/3", node_id: "PR_3", draft: true };
      return method === "GET" ? [] : pull;
    });
  const context = (fetch: typeof globalThis.fetch): NightContext => ({
    config,
    night: "2026-12-23",
    nightDir,
    targetDir,
    queue: openQueue(nightDir),
    log: createNightLog(nightDir),
    spend: () => {},
    budgetUsd: 5,
    fetch,
  });
  const read = (file: string) => readFileSync(path.join(nightDir, file), "utf8");
  return { fork, config, targetDir, branch, api, context, read };
}

const quick = { gatePollMs: 5, gateTimeoutMs: 40 };

test("a passing gate: the branch is pushed, the PR marked ready and the report written", async (t) => {
  const { fork, targetDir, branch, api, context, read } = await publishSetup(t);
  const base = await git(fork, ["rev-parse", "dev"]);
  const { calls, fetch } = api({ projectStatus: { status: "OK" } });
  await finishNight(context(fetch), quick);

  assert.equal(await git(fork, ["rev-parse", branch]), await git(targetDir, ["rev-parse", "HEAD"]));
  assert.equal(await git(fork, ["rev-parse", "dev"]), base);
  assert.ok(calls.some((c) => c.url.pathname === "/graphql"));
  assert.deepEqual(JSON.parse(read("outcome.json")), {
    gate: { status: "PASSED", detail: "" },
    pr: { number: 3, url: "https://github.com/prayag-1771/dayjs/pull/3", draft: false },
  });
  assert.match(read("night-shift.log"), /quality gate on PR #3: PASSED/);
  assert.match(read("night-shift.log"), /morning report written/);
  assert.match(read("morning-report.md"), /pull\/3 \(ready for review\)/);
  assert.doesNotMatch(read("events.jsonl") + read("morning-report.html"), /gh-secret|sonar-secret/);
});

test("a failed or missing gate leaves the PR a draft and the report says why", async (t) => {
  const { api, context, read } = await publishSetup(t);
  const failed = api({
    projectStatus: { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_violations", actualValue: "2", errorThreshold: "0" }] },
  });
  await finishNight(context(failed.fetch), quick);
  assert.match(read("morning-report.md"), /\(draft\)/);
  assert.match(read("morning-report.md"), /Quality gate: FAILED - new_violations is 2 \(limit 0\)/);

  const missing = api(new Response("", { status: 404 }));
  await finishNight(context(missing.fetch), quick);
  assert.match(read("morning-report.md"), /NOT CHECKED - no analysis of the pull request arrived in time/);
  const denied = api(new Response("bad token", { status: 401 }));
  await finishNight(context(denied.fetch), quick);
  assert.match(read("morning-report.md"), /NOT CHECKED - SonarQube .* HTTP 401 bad token/);
  assert.equal(denied.calls.filter((c) => c.url.host === "sonarcloud.io").length, 1);
  assert.equal([failed, missing, denied].flatMap((s) => s.calls).filter((c) => c.url.pathname === "/graphql").length, 0);

  const unconfigured = context(api({}).fetch);
  unconfigured.config = { ...unconfigured.config, env: { GITHUB_TOKEN: "gh-secret" } };
  await finishNight(unconfigured, quick);
  assert.match(read("morning-report.md"), /SonarQube is not configured/);
});

test("nothing is pushed without commits or to anything but the fork, and the report is still written", async (t) => {
  const empty = await publishSetup(t, false);
  const none = empty.api({});
  await finishNight(empty.context(none.fetch), quick);
  assert.equal(none.calls.length, 0);
  assert.match(empty.read("morning-report.md"), /no commits, so there is no pull request/);

  const wrong = await publishSetup(t);
  await git(wrong.targetDir, ["remote", "set-url", "origin", "https://github.com/iamkun/dayjs.git"]);
  const unused = wrong.api({});
  await finishNight(wrong.context(unused.fetch), quick);
  assert.equal(unused.calls.length, 0);
  assert.match(wrong.read("night-shift.log"), /could not publish the night: Refusing to push/);
  await assert.rejects(git(wrong.fork, ["rev-parse", "--verify", wrong.branch]));
});

test("setup-fork adds the Sonar files to the fork's base branch once", async (t) => {
  const dir = project(t, ["a"]);
  const config = projectConfig(dir);
  config.target = { ...config.target, repo: await makeFork(dir), baseBranch: "dev" };
  assert.deepEqual(await setupFork(config), [".github/workflows/sonar.yml", "sonar-project.properties"]);
  const show = (file: string) => git(config.target.repo, ["show", `dev:${file}`]);
  assert.match(await show("sonar-project.properties"), /sonar\.projectKey=prayag-1771_dayjs/);
  const workflow = await show(".github/workflows/sonar.yml");
  assert.match(workflow, /branches: \["dev"\]/);
  assert.match(workflow, /SONAR_TOKEN: \$\{\{ secrets\.SONAR_TOKEN \}\}/);
  // Failing tests of the target's own must not stop the analysis.
  assert.match(workflow, /# The analysis must still run[\s\S]*run: npx jest .*\n {8}continue-on-error: true\n/);
  assert.deepEqual(await setupFork(config), []);
  assert.equal((await git(config.target.repo, ["rev-list", "--count", "dev"])).trim(), "2");

  config.target = { ...config.target, repo: config.target.upstream };
  await assert.rejects(setupFork(config), /only changes the fork/);
});

test("setup-fork --force rewrites only the files that differ from the template", async (t) => {
  const dir = project(t, ["a"]);
  const config = projectConfig(dir);
  const fork = await makeFork(dir);
  config.target = { ...config.target, repo: fork, baseBranch: "dev" };
  await setupFork(config);
  const workflow = ".github/workflows/sonar.yml";
  const show = (file: string) => git(fork, ["show", `dev:${file}`]);
  const template = await show(workflow);
  const commits = async () => (await git(fork, ["rev-list", "--count", "dev"])).trim();

  // Someone else's version of one of the two files.
  const other = path.join(dir, "other");
  await git(dir, ["clone", "--quiet", fork, other]);
  writeFileSync(path.join(other, workflow), "name: old\n");
  await git(other, ["commit", "--quiet", "-a", "-m", "edit"]);
  await git(other, ["push", "--quiet", "origin", "dev"]);

  assert.deepEqual(await setupFork(config), []);
  assert.equal(await show(workflow), "name: old\n");
  assert.deepEqual(await setupFork(config, { force: true }), [workflow]);
  assert.equal(await show(workflow), template);
  assert.equal(await show("README.md"), "fork\n");
  assert.equal(await commits(), "4");
  assert.deepEqual(await setupFork(config, { force: true }), []);
  assert.equal(await commits(), "4");

  config.target = { ...config.target, repo: config.target.upstream };
  await assert.rejects(setupFork(config, { force: true }), /only changes the fork/);
});

test("rescoring runs the graveyard tests too and stores the after score", async (t) => {
  const dir = project(t, ["math"]);
  const targetDir = path.join(dir, "target");
  const nightDir = path.join(dir, "night");
  mkdirSync(path.join(targetDir, "test"), { recursive: true });
  mkdirSync(nightDir);
  writeFileSync(path.join(targetDir, "test", "math.graveyard.test.js"), "");
  const strykerBin = path.join(dir, "stryker.cjs");
  const report = path.join(import.meta.dirname, "fixtures", "stryker-report.duration.json");
  writeFileSync(
    strykerBin,
    `const fs = require('node:fs'); const config = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
     fs.copyFileSync(${JSON.stringify(report)}, config.jsonReporter.fileName);`,
  );
  const baseline = { total: 1, killed: 0, timeout: 0, survived: 1, noCoverage: 0, score: 0 };
  writeFileSync(path.join(nightDir, "scores.json"), JSON.stringify({ math: { source: "src/math.js", baseline } }));
  const queue = openQueue(nightDir);
  enqueueRescoreUnit(queue, unit("math"));
  const context = {
    config: projectConfig(dir),
    targetDir,
    nightDir,
    log: createNightLog(nightDir),
  } as NightContext;
  await rescoreUnitJob({ strykerBin })(queue.list()[0]!, context);

  const scores = JSON.parse(readFileSync(path.join(nightDir, "scores.json"), "utf8"));
  assert.deepEqual(scores.math.baseline, baseline);
  assert.equal(scores.math.after.survived, 36);
  const config = readFileSync(path.join(nightDir, "stryker", "math.after.config.json"), "utf8");
  assert.match(config, /test\/math\.test\.js test\/math\.graveyard\.test\.js/);
});

test("plan prints the ranking and writes nothing", async (t) => {
  const dir = project(t, ["a", "b"]);
  const file = path.join(dir, "graveyard.config.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  // Without a sonar section, so that no SONAR_TOKEN of this machine leads to a network call.
  delete raw.sonar;
  writeFileSync(file, JSON.stringify(raw));
  let out = "";
  assert.equal(await run(["plan"], { out: (text) => (out += text), err: (text) => (out += text) }, dir), 0);
  assert.match(out, /2 units, ranked by line count/);
  assert.match(out, /not cloned yet/);
  assert.match(out, /push to prayag-1771\/dayjs, open a draft PR/);
  assert.equal(existsSync(path.join(dir, "runs")), false);

  let err = "";
  assert.equal(await run(["report"], { out: () => {}, err: (text) => (err += text) }, dir), 1);
  assert.match(err, /No night has run yet/);
});
