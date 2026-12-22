// The night's trace sink: a file always, and Future AGI when its keys are there. SPEC.md section 12.
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CompositeTraceSink,
  FileTraceSink,
  futureAgiTracesUrl,
  FutureAgiTraceSink,
  type TraceEvent,
  type TraceSink,
} from "@future-agi/omega-core";
import { secretValues, type LoadedConfig } from "./config.ts";
import type { NightLog } from "./log.ts";

const DEFAULT_PROJECT = "graveyard-shift";
const FLUSH_LIMIT_MS = 20_000;

export interface NightTracing {
  /** The `trace` of every OmegaRuntime of the night. */
  sink: TraceSink;
  /** Sends what is left, within the limit, and lets go of the process. Never throws. */
  close(): Promise<void>;
}

/** The trace file is committed with the log, so secrets are kept out of it too. */
function redacting(sink: TraceSink, secrets: string[]): TraceSink {
  // As the secrets appear inside JSON.
  const escaped = secrets.map((secret) => JSON.stringify(secret).slice(1, -1));
  return {
    record(event) {
      const json = JSON.stringify(event);
      if (!escaped.some((secret) => json.includes(secret))) return sink.record(event);
      const clean = escaped.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), json);
      return sink.record(JSON.parse(clean) as TraceEvent);
    },
  };
}

/** The keys go to the sink directly, never into process.env: the night's tests inherit that. */
function futureAgiSink(config: Pick<LoadedConfig, "env" | "tracing">) {
  const { env } = config;
  const apiKey = env.FI_API_KEY?.trim();
  const secretKey = env.FI_SECRET_KEY?.trim();
  if (!apiKey || !secretKey) return undefined;
  const projectName = env.FI_PROJECT_NAME?.trim() || DEFAULT_PROJECT;
  const baseUrl = env.FI_BASE_URL?.trim();
  // Aborted on giving up, so that no request or retry wait holds the process.
  const gaveUp = new AbortController();
  const sink = new FutureAgiTraceSink({
    apiKey,
    secretKey,
    projectName,
    ...(baseUrl && { url: futureAgiTracesUrl(baseUrl) }),
    captureContent: config.tracing?.captureContent ?? false,
    secretValues: secretValues(env),
    fetch: (input, init) =>
      fetch(input, { ...init, signal: AbortSignal.any([gaveUp.signal, ...(init?.signal ? [init.signal] : [])]) }),
    sleep: (ms) => sleep(ms, undefined, { signal: gaveUp.signal }).catch(() => {}),
  });
  return { sink, projectName, giveUp: () => gaveUp.abort() };
}

async function send(
  remote: NonNullable<ReturnType<typeof futureAgiSink>>,
  log: NightLog,
  limitMs: number,
): Promise<void> {
  const limit = new AbortController();
  try {
    const late = await Promise.race([
      remote.sink.flush().then(() => false),
      sleep(limitMs, true, { signal: limit.signal }),
    ]);
    const lost = remote.sink.stats().droppedEvents.post_failed;
    if (late) {
      log.log("system", `sending traces to Future AGI took more than ${limitMs / 1000} s: giving up`);
    } else if (lost > 0) {
      log.log("system", `could not send ${lost} trace event(s) to Future AGI`);
    }
  } catch (error) {
    log.log("system", `could not send traces to Future AGI: ${(error as Error).message}`);
  } finally {
    limit.abort();
    remote.giveUp();
    remote.sink.close();
  }
}

/** Built once per night process; says in the log where the traces go. */
export function createTracing(
  nightDir: string,
  config: Pick<LoadedConfig, "env" | "tracing">,
  log: NightLog,
  options: { flushLimitMs?: number } = {},
): NightTracing {
  const file = redacting(new FileTraceSink(path.join(nightDir, "trace.json")), secretValues(config.env));
  const only = `tracing to runs/${path.basename(nightDir)}/trace.json only`;
  let remote: ReturnType<typeof futureAgiSink>;
  try {
    remote = futureAgiSink(config);
    log.log("system", remote ? `tracing to Future AGI as project ${remote.projectName}` : `${only} (no Future AGI keys)`);
  } catch (error) {
    log.log("system", `${only} (Future AGI could not be set up: ${(error as Error).message})`);
  }
  return {
    // The composite keeps a failing sink from failing a run.
    sink: new CompositeTraceSink(remote ? [file, remote.sink] : [file]),
    async close() {
      if (remote) await send(remote, log, options.flushLimitMs ?? FLUSH_LIMIT_MS);
    },
  };
}
