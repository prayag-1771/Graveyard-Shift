// Adds the Sonar workflow and sonar-project.properties to the fork's base branch, once. SPEC.md section 9.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LoadedConfig } from "./config.ts";
import { git } from "./tools/git.ts";
import { repoSlug } from "./tools/github.ts";

const CLONE_TIMEOUT_MS = 10 * 60_000;

export function forkFiles(config: LoadedConfig): Record<string, string> {
  const { sonar, target } = config;
  if (!sonar) throw new Error("graveyard.config.json has no sonar section");
  const workflow = `name: sonar

on:
  push:
    branches: [${JSON.stringify(target.baseBranch)}]
  pull_request:

permissions:
  contents: read
  pull-requests: read

jobs:
  sonar:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: ${target.install}
      - run: npx jest --coverage --coverageReporters=lcov --coverageDirectory=coverage
      - uses: SonarSource/sonarqube-scan-action@v6
        env:
          SONAR_TOKEN: \${{ secrets.SONAR_TOKEN }}
`;
  const properties = [
    `sonar.projectKey=${sonar.projectKey}`,
    `sonar.organization=${sonar.organization}`,
    ...(sonar.cloud === "us" ? ["sonar.region=us"] : []),
    "sonar.sources=src",
    "sonar.tests=test",
    "sonar.javascript.lcov.reportPaths=coverage/lcov.info",
    "",
  ].join("\n");
  return { ".github/workflows/sonar.yml": workflow, "sonar-project.properties": properties };
}

/**
 * Works in its own temporary clone, so a night in progress is not disturbed. Files the fork
 * already has are left as they are. Returns the files added.
 */
export async function setupFork(config: LoadedConfig): Promise<string[]> {
  const { repo, upstream, baseBranch } = config.target;
  if ((repoSlug(repo) ?? repo) === (repoSlug(upstream) ?? upstream)) {
    throw new Error("target.repo is the upstream repository; setup-fork only changes the fork");
  }
  const files = forkFiles(config);
  const dir = mkdtempSync(path.join(tmpdir(), "graveyard-fork-"));
  try {
    await git(dir, ["clone", "--quiet", "--depth", "1", "--branch", baseBranch, repo, "."], {
      timeoutMs: CLONE_TIMEOUT_MS,
    });
    const added = Object.keys(files).filter((file) => !existsSync(path.join(dir, file)));
    if (added.length === 0) return added;
    for (const file of added) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), files[file]!);
    }
    await git(dir, ["add", "--", ...added]);
    await git(dir, ["commit", "--quiet", "-m", "Add SonarQube Cloud analysis"]);
    await git(dir, ["push", "--quiet", "origin", `HEAD:refs/heads/${baseBranch}`], { timeoutMs: CLONE_TIMEOUT_MS });
    return added;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
