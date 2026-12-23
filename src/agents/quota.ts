// Which models are free: per-minute limits and used-up daily quotas. SPEC.md section 10,
// "Daily quotas and fallbacks".
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { formatTime, type NightLog } from "../log.ts";
import { readJson, writeJson } from "../night.ts";
import { RateLimitError, rateLimitDelayMs, RETRY_DELAY } from "./rateLimit.ts";

const HOUR_MS = 60 * 60_000;
const QUOTA_ID = /quotaId[\\"']*\s*[:=]\s*[\\"']*([\w-]+)/g;

/**
 * How long a 429 takes its model out for the day: it names a per-day quota or asks for more than
 * an hour. Undefined for an ordinary rate limit.
 */
export function usedUpForMs(error: unknown): number | undefined {
  let text = "";
  let retryAfter: number | undefined;
  for (let e = error, depth = 0; e instanceof Error && depth < 8; e = e.cause, depth++) {
    text += `${e.message}\n`;
    const { retryAfterMs } = e as Error & { retryAfterMs?: unknown };
    if (typeof retryAfterMs === "number") retryAfter ??= retryAfterMs;
  }
  const seconds = RETRY_DELAY.exec(text)?.[1];
  const delay = seconds === undefined ? retryAfter : Number(seconds) * 1000;
  if ([...text.matchAll(QUOTA_ID)].some((match) => match[1]!.includes("PerDay"))) return delay ?? HOUR_MS;
  return delay !== undefined && delay > HOUR_MS ? delay : undefined;
}

const quotaFile = (nightDir: string) => path.join(nightDir, "quota.json");
/** One line per model call, and one each time a model is used up; the report reads it. */
const callsFile = (nightDir: string) => path.join(nightDir, "calls.jsonl");

export class ModelQuota {
  readonly nightDir: string;
  private readonly log: NightLog;
  private readonly now: () => number;
  private readonly usedUp: Map<string, number>;
  /** Per-minute limits are short, so they are not kept across a restart. */
  private readonly limited = new Map<string, number>();
  private readonly logged: Set<string>;

  constructor(nightDir: string, log: NightLog, now: () => number = Date.now) {
    this.nightDir = nightDir;
    this.log = log;
    this.now = now;
    this.usedUp = new Map(Object.entries(readJson<Record<string, number>>(quotaFile(nightDir)) ?? {}));
    this.logged = new Set(this.usedUp.keys());
  }

  private freeAt(model: string): number {
    return Math.max(this.usedUp.get(model) ?? 0, this.limited.get(model) ?? 0);
  }

  /** When the first of these models is free; a time that has passed when one is free now. */
  nextFree(models: string[]): number {
    return Math.min(...models.map((model) => this.freeAt(model)));
  }

  /** Until when each writer's skip has been said, so that it is said once per stretch. */
  private readonly skipped = new Map<string, number>();

  /** Whether this is the first skip of the writer since one of its models was last free. */
  firstSkip(writer: string, models: string[]): boolean {
    const first = this.now() >= (this.skipped.get(writer) ?? 0);
    this.skipped.set(writer, this.nextFree(models));
    return first;
  }

  isFree(model: string): boolean {
    return this.freeAt(model) <= this.now();
  }

  called(model: string): void {
    appendFileSync(callsFile(this.nightDir), `${JSON.stringify({ model })}\n`);
  }

  /** Takes the model out if the error is a rate limit; says whether it was one. */
  refused(model: string, error: unknown, role: string, roleModels: string[]): boolean {
    const delay = rateLimitDelayMs(error);
    if (delay === undefined) return false;
    this.takeOut(model, delay, usedUpForMs(error), role, roleModels);
    return true;
  }

  takeOut(model: string, delayMs: number, usedUpMs: number | undefined, role: string, roleModels: string[]): void {
    const now = this.now();
    if (usedUpMs === undefined) {
      this.limited.set(model, now + delayMs);
      return;
    }
    this.useUp(model, Math.round(now + usedUpMs), "daily quota", role, roleModels);
  }

  /** Takes the model out until then, across restarts. */
  useUp(model: string, until: number, what: "daily quota" | "allowance", role: string, roleModels: string[]): void {
    const now = this.now();
    this.usedUp.set(model, until);
    // The file is shared: what another worker recorded is kept. No await, so nothing comes between.
    for (const [name, other] of Object.entries(readJson<Record<string, number>>(quotaFile(this.nightDir)) ?? {})) {
      this.usedUp.set(name, Math.max(other, this.usedUp.get(name) ?? 0));
    }
    writeJson(quotaFile(this.nightDir), Object.fromEntries(this.usedUp));
    appendFileSync(callsFile(this.nightDir), `${JSON.stringify({ model, usedUpAt: now, until })}\n`);
    if (this.logged.has(model)) return;
    this.logged.add(model);
    const next = roleModels.find((name) => this.isFree(name)) ?? "no model";
    const time = formatTime(new Date(until));
    this.log.log("system", `${model} used up its ${what} until ${time}; ${role} now uses ${next}`);
  }

  /** Out until a set time, not merely held back by a per-minute limit. */
  isUsedUp(model: string): boolean {
    return (this.usedUp.get(model) ?? 0) > this.now();
  }

  /** The deferral until the first of these models is free again. */
  deferral(models: string[]): RateLimitError {
    const [first] = [...models].sort((a, b) => this.freeAt(a) - this.freeAt(b));
    // A short limit can run out before this is asked; a deferral is still a wait, never "0 s".
    return new RateLimitError(first!, Math.max(1, this.freeAt(first!) - this.now()));
  }
}

export interface ModelUse {
  calls: number;
  usedUp?: { at: number; until: number };
}

export function readModelUse(nightDir: string): Map<string, ModelUse> {
  const models = new Map<string, ModelUse>();
  const file = callsFile(nightDir);
  if (!existsSync(file)) return models;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    let entry: { model?: unknown; usedUpAt?: number; until?: number };
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // A kill can leave a torn line.
    }
    if (typeof entry?.model !== "string") continue;
    const use = models.get(entry.model) ?? { calls: 0 };
    if (entry.usedUpAt === undefined) use.calls++;
    else use.usedUp = { at: entry.usedUpAt, until: entry.until! };
    models.set(entry.model, use);
  }
  return models;
}
