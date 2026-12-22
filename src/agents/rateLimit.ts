// A rate limit is not a failed attempt: the night puts the job back and waits. SPEC.md section 10.
const DEFAULT_DELAY_MS = 60_000;
const MAX_DELAY_MS = 15 * 60_000;

/** Thrown when the job goes back on the queue for a while without using an attempt. */
export class DeferredError extends Error {
  readonly model: string;
  readonly retryInMs: number;

  constructor(model: string, state: string, retryInMs: number, options?: ErrorOptions) {
    super(`${model} ${state}, retrying in ${Math.ceil(retryInMs / 1000)} s`, options);
    this.model = model;
    this.retryInMs = retryInMs;
  }
}

export class RateLimitError extends DeferredError {
  override name = "RateLimitError";

  constructor(model: string, retryInMs: number, options?: ErrorOptions) {
    super(model, "rate-limited", retryInMs, options);
  }
}

const RATE_LIMIT_TEXT = /RESOURCE_EXHAUSTED|\bHTTP[ /]?429\b|\b429 Too Many Requests\b|\brate[ _-]?limit/i;

/** The provider's "retryDelay": "34s", as it appears in an error body, escaped or not. */
export const RETRY_DELAY = /retryDelay[\\"']*\s*[:=]\s*[\\"']*(\d+(?:\.\d+)?)s/;

const clamp = (ms: number) => Math.min(Math.max(ms, 0), MAX_DELAY_MS);

/** How long to wait, or undefined when the text does not report a rate limit. */
export function delayFromText(text: string): number | undefined {
  if (!RATE_LIMIT_TEXT.test(text)) return undefined;
  const seconds = RETRY_DELAY.exec(text)?.[1];
  return clamp(seconds === undefined ? DEFAULT_DELAY_MS : Number(seconds) * 1000);
}

/** How long to wait after this error, or undefined when it is not a rate limit. */
export function rateLimitDelayMs(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const { status, retryAfterMs } = error as Error & { status?: unknown; retryAfterMs?: unknown };
  const fromText = delayFromText(error.message);
  if (status === 429) {
    if (typeof retryAfterMs === "number") return clamp(retryAfterMs);
    return fromText ?? delayFromText(`HTTP 429 ${error.message}`);
  }
  // A wrapper keeps the provider's error as its cause.
  return fromText ?? rateLimitDelayMs(error.cause);
}
