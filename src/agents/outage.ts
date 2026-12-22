// An overloaded or unreachable provider is not a failed attempt either: the job waits longer each
// time, up to a limit. SPEC.md section 10, "Provider outages".
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DeferredError, rateLimitDelayMs } from "./rateLimit.ts";

const BASE_DELAY_MS = 30_000;
const MAX_DELAY_MS = 15 * 60_000;
/** This many deferrals in a row count as a failed attempt. */
export const OUTAGE_LIMIT = 10;

export class OutageError extends DeferredError {
  override name = "OutageError";

  constructor(model: string, retryInMs = 0) {
    super(model, "unavailable", retryInMs);
  }
}

/** 30 s, 60 s, 120 s, ..., at most 15 minutes; `count` starts at 1. */
export function outageDelayMs(count: number, baseMs = BASE_DELAY_MS): number {
  return Math.min(baseMs * 2 ** (count - 1), MAX_DELAY_MS);
}

const HTTP_STATUSES: readonly unknown[] = [500, 502, 503, 504];
const CODES: readonly unknown[] = [
  ...["UNAVAILABLE", "INTERNAL", "DEADLINE_EXCEEDED"],
  ...["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN"],
  "MODEL_STREAM_STALLED",
];

/** Several small patterns rather than one large one. A bare number or "internal" is not enough. */
const TEXT: readonly RegExp[] = [
  /\bHTTP[ /]?50[0234]\b/i,
  /\bfailed: 50[0234]\b/,
  /\b50[0234] (?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)/i,
  /\b(?:UNAVAILABLE|DEADLINE_EXCEEDED)\b/,
  /\bINTERNAL:|\b50[0234] INTERNAL\b|\b[Ss]tatus\W{1,10}INTERNAL\b/,
  /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN)\b/,
  /\bfetch failed\b/i,
  /\bModel stream stalled\b/i,
];

export const outageInText = (text: string) => TEXT.some((pattern) => pattern.test(text));

interface Failure {
  message?: unknown;
  status?: unknown;
  statusCode?: unknown;
  code?: unknown;
  cause?: unknown;
  errors?: unknown;
}

/** Looks at the error, its causes and the errors an AggregateError holds. */
function shows(error: unknown, depth: number): boolean {
  if (typeof error !== "object" || error === null || depth > 8) return false;
  const { message, status, statusCode, code, cause, errors } = error as Failure;
  if ([status, statusCode].some((value) => HTTP_STATUSES.includes(value))) return true;
  if ([status, code].some((value) => CODES.includes(value))) return true;
  if (typeof message === "string" && outageInText(message)) return true;
  return [cause, ...(Array.isArray(errors) ? errors : [])].some((inner) => shows(inner, depth + 1));
}

/** A rate limit has its own handling, so an error that is both is not an outage. */
export function isOutage(error: unknown): boolean {
  return rateLimitDelayMs(error) === undefined && shows(error, 0);
}

// The number of deferrals in a row, per job, kept with the night's other state.
const countFile = (nightDir: string, key: string) =>
  path.join(nightDir, "outages", `${createHash("sha256").update(key).digest("hex")}.json`);

export function readOutages(nightDir: string, key: string): number {
  const file = countFile(nightDir, key);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { count: number }).count : 0;
}

export function writeOutages(nightDir: string, key: string, count: number): void {
  const file = countFile(nightDir, key);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify({ count })}\n`);
  renameSync(`${file}.tmp`, file);
}

export function clearOutages(nightDir: string, key: string): void {
  rmSync(countFile(nightDir, key), { force: true });
}
