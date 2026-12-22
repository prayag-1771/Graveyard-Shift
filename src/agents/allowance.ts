// Tirion's own allowance with its provider. SPEC.md section 10, "Daily quotas and fallbacks".
import { DeferredError } from "./rateLimit.ts";

const HOUR_MS = 60 * 60_000;
const UNIT_MS: Record<string, number> = { d: 24 * HOUR_MS, h: HOUR_MS, m: 60_000, s: 1000 };

export class AllowanceError extends DeferredError {
  override name = "AllowanceError";
  /** When the allowance resets, epoch ms. */
  readonly until: number;

  constructor(until: number, now: number) {
    super("tirion", "out of allowance", Math.max(0, until - now));
    this.until = until;
  }
}

/**
 * When an allowance that ran out resets, or undefined when the text does not say one did.
 * The time in parentheses is local. Without a readable one it is now plus the duration, and
 * without either, an hour from now.
 */
export function allowanceReset(text: string, now: number): number | undefined {
  const start = text.indexOf("quota exhausted");
  if (start < 0) return undefined;
  const line = text.slice(start).split("\n")[0]!;

  const time = /\((\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d)\)/.exec(line);
  if (time) {
    const [year, month, day, hour, minute] = time.slice(1).map(Number);
    const date = new Date(year!, month! - 1, day, hour, minute);
    // Date rolls 13:70 over instead of refusing it.
    if (date.getMonth() === month! - 1 && date.getDate() === day && date.getHours() < 24 && minute! < 60) {
      return date.getTime();
    }
  }

  const resets = line.indexOf("resets in ");
  const duration = resets < 0 ? "" : line.slice(resets).split("(")[0]!;
  let ms = 0;
  for (const [, count, unit] of duration.matchAll(/\b(\d{1,9}) ?([dhms])\b/g)) ms += Number(count) * UNIT_MS[unit!]!;
  return now + (ms || HOUR_MS);
}
