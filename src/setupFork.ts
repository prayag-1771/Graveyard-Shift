// Adds the Sonar workflow and sonar-project.properties to the fork's base branch, once. SPEC.md section 9.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
      # The analysis must still run when some of the project's own tests fail (dayjs has a DST test
      # that already fails on its dev branch): Jest writes the coverage report either way.
      - run: npx jest --coverage --coverageReporters=lcov --coverageDirectory=coverage
        continue-on-error: true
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

/** A checkout may use CRLF, which is not a difference in content. */
const differs = (file: string, content: string) => readFileSync(file, "utf8").replaceAll("\r\n", "\n") !== content;

/**
 * Works in its own temporary clone, so a night in progress is not disturbed. Files the fork
 * already has are left as they are, unless `force` is set: then those that differ from the
 * template are rewritten. The push is an ordinary one. Returns the files written.
 */
export async function setupFork(config: LoadedConfig, options: { force?: boolean } = {}): Promise<string[]> {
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
    const written = Object.entries(files).filter(([file, content]) => {
      const existing = path.join(dir, file);
      return !existsSync(existing) || (options.force === true && differs(existing, content));
    });
    const names = written.map(([file]) => file);
    if (names.length === 0) return names;
    for (const [file, content] of written) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), content);
    }
    await git(dir, ["add", "--", ...names]);
    const message = options.force ? "Update SonarQube Cloud analysis" : "Add SonarQube Cloud analysis";
    await git(dir, ["commit", "--quiet", "-m", message]);
    await git(dir, ["push", "--quiet", "origin", `HEAD:refs/heads/${baseBranch}`], { timeoutMs: CLONE_TIMEOUT_MS });
    return names;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
