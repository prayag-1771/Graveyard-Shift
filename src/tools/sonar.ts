// SonarQube Cloud Web API: file measures, the unit ranking and a pull request's quality gate. SPEC.md section 9.
import type { SonarConfig, UnitConfig } from "../config.ts";

const PAGE_SIZE = 500;
const REQUEST_TIMEOUT_MS = 30_000;

export interface FileMeasures {
  complexity: number;
  /** Percentage; 0 when SonarQube has no coverage for the file. */
  coverage: number;
  ncloc: number;
}

export interface QualityGate {
  /** "pending" until SonarQube has analysed the pull request. */
  status: "passed" | "failed" | "pending";
  /** The failed conditions, readable. */
  failures: string[];
}

export class HttpError extends Error {
  override name = "HttpError";
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function sonarBaseUrl(cloud: SonarConfig["cloud"]): string {
  return cloud === "us" ? "https://sonarqube.us" : "https://sonarcloud.io";
}

export class SonarClient {
  private readonly base: string;
  private readonly token: string;
  private readonly fetch: typeof fetch;

  constructor(options: { cloud: SonarConfig["cloud"]; token: string; fetch?: typeof fetch }) {
    this.base = sonarBaseUrl(options.cloud);
    this.token = options.token;
    this.fetch = options.fetch ?? fetch;
  }

  private async get<T>(path: string, query: Record<string, string>): Promise<T> {
    const response = await this.fetch(`${this.base}${path}?${new URLSearchParams(query)}`, {
      headers: { authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      const body = (await response.text()).slice(0, 300);
      throw new HttpError(`SonarQube ${path} failed: HTTP ${response.status} ${body}`, response.status);
    }
    return (await response.json()) as T;
  }

  /** Measures of every file in the project, by its path. */
  async fileMeasures(projectKey: string): Promise<Map<string, FileMeasures>> {
    interface Page {
      paging: { total: number };
      components: { path?: string; measures?: { metric: string; value?: string }[] }[];
    }
    const files = new Map<string, FileMeasures>();
    for (let page = 1; ; page++) {
      const { paging, components } = await this.get<Page>("/api/measures/component_tree", {
        component: projectKey,
        metricKeys: "cognitive_complexity,coverage,ncloc",
        qualifiers: "FIL",
        ps: String(PAGE_SIZE),
        p: String(page),
      });
      for (const { path, measures = [] } of components) {
        const value = (metric: string) => Number(measures.find((m) => m.metric === metric)?.value ?? 0);
        if (path) {
          files.set(path, { complexity: value("cognitive_complexity"), coverage: value("coverage"), ncloc: value("ncloc") });
        }
      }
      if (components.length === 0 || page * PAGE_SIZE >= paging.total) return files;
    }
  }

  async qualityGate(projectKey: string, pullRequest: number): Promise<QualityGate> {
    interface Status {
      projectStatus: {
        status: string;
        conditions?: { status: string; metricKey: string; actualValue?: string; errorThreshold?: string }[];
      };
    }
    let body: Status;
    try {
      body = await this.get<Status>("/api/qualitygates/project_status", {
        projectKey,
        pullRequest: String(pullRequest),
      });
    } catch (error) {
      // The pull request is unknown until its first analysis.
      if (error instanceof HttpError && error.status === 404) return { status: "pending", failures: [] };
      throw error;
    }
    const { status, conditions = [] } = body.projectStatus;
    const failures = conditions
      .filter((c) => c.status === "ERROR")
      .map((c) => `${c.metricKey} is ${c.actualValue ?? "?"} (limit ${c.errorThreshold ?? "?"})`);
    return { status: status === "OK" ? "passed" : status === "ERROR" ? "failed" : "pending", failures };
  }
}

export type Priority = "high" | "normal" | "low";

/** For a list sorted strongest first: the top quarter is high, the bottom quarter low. */
export function prioritize<T>(sorted: T[]): (T & { priority: Priority })[] {
  const quarter = Math.round(sorted.length / 4);
  return sorted.map((entry, i) => ({
    ...entry,
    priority: i < quarter ? "high" : i < sorted.length - quarter ? "normal" : "low",
  }));
}

export function rankScore({ complexity, coverage }: FileMeasures): number {
  return complexity * (1 + (100 - coverage) / 100);
}

export function rankBySonar(units: UnitConfig[], measures: Map<string, FileMeasures>) {
  const scored = units.map((unit) => {
    const found = measures.get(unit.source);
    return { unit, measures: found, score: found ? rankScore(found) : 0 };
  });
  return prioritize(scored.sort((a, b) => b.score - a.score));
}
