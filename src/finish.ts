// Step 4 of the night: push, draft pull request, quality gate and morning report. SPEC.md sections 8 and 9.
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { writeJson, type NightContext } from "./night.ts";
import { writeMorningReport, type Outcome } from "./report/morningReport.ts";
import { git, pushBranch } from "./tools/git.ts";
import { GitHubClient, githubToken, repoSlug, type PullRequest } from "./tools/github.ts";
import { HttpError, SonarClient, type QualityGate } from "./tools/sonar.ts";

const GATE_TIMEOUT_MS = 15 * 60_000;
const GATE_POLL_MS = 30_000;

export interface FinishOptions {
  gateTimeoutMs?: number;
  gatePollMs?: number;
}

/** Pushes the night branch to the fork and returns its draft PR, or undefined when there is nothing to push. */
async function openPullRequest({ config, night, targetDir, log, fetch }: NightContext) {
  const { target, github } = config;
  const base = target.baseBranch;
  const branch = `${target.nightBranchPrefix}${night}`;
  const commits = Number(await git(targetDir, ["rev-list", "--count", `origin/${base}..refs/heads/${branch}`]));
  if (commits === 0) return undefined;

  // Only ever the night branch, and only to the fork.
  const origin = (await git(targetDir, ["config", "--get", "remote.origin.url"])).trim();
  if (branch === base) throw new Error(`Refusing to push to the base branch ${base}`);
  if (origin !== target.repo || (repoSlug(origin) ?? origin) === (repoSlug(target.upstream) ?? target.upstream)) {
    throw new Error(`Refusing to push: origin is ${origin}, not the fork ${target.repo}`);
  }
  await pushBranch(targetDir, branch);
  log.log("system", `pushed ${branch} (${commits} commit(s))`);

  const client = new GitHubClient({ ...github, upstream: target.upstream, token: await githubToken(config.env), fetch });
  let pull = await client.findPullRequest(branch, base);
  if (!pull) {
    pull = await client.createDraft({
      branch,
      base,
      title: `test: Graveyard Shift ${night}`,
      body:
        `Tests written overnight by Graveyard Shift, ${commits} commit(s). Each one kills a mutant that the existing ` +
        "tests did not catch, and was checked by running it and Stryker. Only graveyard test files are changed.",
    });
    log.log("system", `opened draft PR #${pull.number}: ${pull.url}`);
  }
  return { client, pull };
}

/** Polls until SonarQube has a verdict, for at most 15 minutes. */
async function waitForGate(context: NightContext, pull: PullRequest, options: FinishOptions): Promise<Outcome["gate"]> {
  const { config, signal, fetch, log } = context;
  const token = config.env.SONAR_TOKEN;
  if (!config.sonar || !token) return { status: "NOT CHECKED", detail: "SonarQube is not configured (SONAR_TOKEN)" };
  const sonar = new SonarClient({ cloud: config.sonar.cloud, token, fetch });
  const deadline = Date.now() + (options.gateTimeoutMs ?? GATE_TIMEOUT_MS);
  log.log("sonar", `waiting for the quality gate on PR #${pull.number}`);
  let problem = "";
  while (!signal?.aborted) {
    let gate: QualityGate | undefined;
    try {
      gate = await sonar.qualityGate(config.sonar.projectKey, pull.number);
      problem = "";
    } catch (error) {
      problem = (error as Error).message;
      // A bad token will not get better by waiting.
      if (error instanceof HttpError && (error.status === 401 || error.status === 403)) break;
    }
    if (gate && gate.status !== "pending") {
      return { status: gate.status === "passed" ? "PASSED" : "FAILED", detail: gate.failures.join("; ") };
    }
    if (Date.now() >= deadline) {
      return { status: "NOT CHECKED", detail: problem || "no analysis of the pull request arrived in time" };
    }
    await sleep(options.gatePollMs ?? GATE_POLL_MS, undefined, { signal }).catch(() => {});
  }
  return { status: "NOT CHECKED", detail: problem || "the night was stopped while waiting" };
}

/** A failure to publish is recorded in the report; it never stops the report from being written. */
export async function finishNight(context: NightContext, options: FinishOptions = {}): Promise<void> {
  const { log, nightDir, config } = context;
  const outcome: Outcome = { gate: { status: "NOT CHECKED", detail: "" } };
  try {
    const opened = await openPullRequest(context);
    if (!opened) {
      outcome.gate.detail = "no commits, so there is no pull request";
    } else {
      const { client, pull } = opened;
      outcome.pr = { number: pull.number, url: pull.url, draft: pull.draft };
      outcome.gate = await waitForGate(context, pull, options);
      log.log("sonar", `quality gate on PR #${pull.number}: ${outcome.gate.status}`, { detail: outcome.gate.detail });
      if (outcome.gate.status === "PASSED" && pull.draft) {
        await client.markReady(pull);
        outcome.pr.draft = false;
      }
    }
  } catch (error) {
    const message = (error as Error).message;
    outcome.gate.detail = [outcome.gate.detail, message].filter(Boolean).join("; ");
    log.log("system", `could not publish the night: ${message}`);
  }
  writeJson(path.join(nightDir, "outcome.json"), outcome);
  if (context.fleet) return;
  writeMorningReport(nightDir, config);
  log.log("report", "morning report written");
}
