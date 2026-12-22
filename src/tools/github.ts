// GitHub: the night's draft pull request on the fork, never on upstream. SPEC.md section 8.
import type { Env } from "../config.ts";
import { runCommand } from "./exec.ts";

const API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 30_000;

export interface PullRequest {
  number: number;
  url: string;
  nodeId: string;
  draft: boolean;
}

/** "owner/repo" in lower case for a GitHub URL, undefined for anything else. */
export function repoSlug(url: string): string | undefined {
  // Split rather than matched: a pattern for this backtracks super-linearly.
  const host = "github.com";
  const at = url.indexOf(host);
  if (at < 0 || !["/", ":"].includes(url.charAt(at + host.length))) return undefined;
  let path = url.slice(at + host.length + 1);
  if (path.endsWith("/")) path = path.slice(0, -1);
  if (path.endsWith(".git")) path = path.slice(0, -".git".length);
  const [owner, repo, ...rest] = path.split("/");
  return owner && repo && rest.length === 0 ? `${owner}/${repo}`.toLowerCase() : undefined;
}

/** GITHUB_TOKEN, or the token the gh CLI is signed in with. */
export async function githubToken(env: Env): Promise<string> {
  if (env.GITHUB_TOKEN) return env.GITHUB_TOKEN;
  const result = await runCommand("gh", ["auth", "token"], { cwd: process.cwd(), env, timeoutMs: REQUEST_TIMEOUT_MS });
  const token = result.stdout.trim();
  if (result.exitCode !== 0 || token === "") throw new Error("No GitHub token: set GITHUB_TOKEN or run gh auth login");
  return token;
}

interface PullJson {
  number: number;
  html_url: string;
  node_id: string;
  draft?: boolean;
}

const toPullRequest = (pull: PullJson): PullRequest => ({
  number: pull.number,
  url: pull.html_url,
  nodeId: pull.node_id,
  draft: pull.draft === true,
});

export class GitHubClient {
  private readonly owner: string;
  private readonly repo: string;
  private readonly token: string;
  private readonly fetch: typeof fetch;

  constructor(options: { owner: string; repo: string; upstream: string; token: string; fetch?: typeof fetch }) {
    if (repoSlug(options.upstream) === `${options.owner}/${options.repo}`.toLowerCase()) {
      throw new Error("config.github names the upstream repository; pull requests are only opened on the fork");
    }
    this.owner = options.owner;
    this.repo = options.repo;
    this.token = options.token;
    this.fetch = options.fetch ?? fetch;
  }

  private async request<T>(method: string, path: string, body?: object): Promise<T> {
    const response = await this.fetch(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "graveyard-shift",
      },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      const text = (await response.text()).slice(0, 500);
      throw new Error(`GitHub ${method} ${path} failed: HTTP ${response.status} ${text}`);
    }
    return (await response.json()) as T;
  }

  private get pulls(): string {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/pulls`;
  }

  async findPullRequest(branch: string, base: string): Promise<PullRequest | undefined> {
    const query = new URLSearchParams({ head: `${this.owner}:${branch}`, base, state: "open" });
    const [pull] = await this.request<PullJson[]>("GET", `${this.pulls}?${query}`);
    return pull && toPullRequest(pull);
  }

  async createDraft(options: { branch: string; base: string; title: string; body: string }): Promise<PullRequest> {
    const { branch, base, title, body } = options;
    return toPullRequest(await this.request<PullJson>("POST", this.pulls, { head: branch, base, title, body, draft: true }));
  }

  /** The REST API cannot take a pull request out of draft, so this one call is GraphQL. */
  async markReady(pull: PullRequest): Promise<void> {
    const result = await this.request<{ errors?: { message: string }[] }>("POST", "/graphql", {
      query: "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }",
      variables: { id: pull.nodeId },
    });
    if (result.errors?.length) {
      throw new Error(`GitHub could not mark the pull request ready: ${result.errors.map((e) => e.message).join("; ")}`);
    }
  }
}
