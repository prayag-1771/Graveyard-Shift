// night-shift.log (human) and events.jsonl (machine). See SPEC.md section 12.
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

export type Agent = "scout" | "mutator" | "hunter" | "triage" | "sonar" | "report" | "system";

export interface NightLog {
  log(agent: Agent, message: string, detail?: Record<string, unknown>): void;
  /** Detail for the dashboard: goes to events.jsonl only, marked `note`, not to the readable log. */
  note(agent: Agent, message: string, detail: Record<string, unknown>): void;
}

/** Local time as HH:MM. */
export function formatTime(date: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

const MAX_TEXT_CHARS = 1000;

/**
 * Untrusted text (command line, config, model or tool output) made safe for one line of a log
 * or the console: it cannot start a new line or drive the terminal, and its length is capped.
 */
export function safeText(value: unknown, maxChars = MAX_TEXT_CHARS): string {
  const line = String(value)
    .replace(/[\r\n]+/g, " ")
    // Other control characters (ESC starts ANSI sequences), line separators and bidi overrides.
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]/gu, " ");
  return line.length > maxChars ? `${line.slice(0, maxChars)}...` : line;
}

export function formatLine(date: Date, agent: Agent, message: string): string {
  return `${formatTime(date)} ${agent.padEnd(8)} ${safeText(message)}`;
}

export function createNightLog(
  runDir: string,
  options: {
    now?: () => Date;
    secrets?: string[];
    echo?: (line: string) => void;
    /** A second folder that gets every line, marked with the label: a fleet's log of one target. */
    mirror?: { dir: string; label: string };
  } = {},
): NightLog {
  const now = options.now ?? (() => new Date());
  const secrets = options.secrets?.filter((secret) => secret !== "") ?? [];
  const redact = (text: string) => secrets.reduce((out, secret) => out.replaceAll(secret, "[redacted]"), text);
  mkdirSync(runDir, { recursive: true });
  const { mirror } = options;
  if (mirror) mkdirSync(mirror.dir, { recursive: true });

  function record(date: Date, agent: Agent, message: string, detail?: Record<string, unknown>, note?: true) {
    // Redacted first, so that the cap cannot leave part of a secret behind.
    const safeMessage = safeText(redact(message));
    const event = { time: date.toISOString(), agent, message: safeMessage, ...(detail && { detail }), note };
    const json = JSON.stringify(event, (_key, value: unknown) => (typeof value === "string" ? redact(value) : value));
    // Each append is a single write of one whole line.
    appendFileSync(path.join(runDir, "events.jsonl"), `${json}\n`);
    if (mirror) {
      const marked = JSON.stringify({ ...JSON.parse(json), target: mirror.label });
      appendFileSync(path.join(mirror.dir, "events.jsonl"), `${marked}\n`);
    }
    return safeMessage;
  }

  return {
    note(agent, message, detail) {
      record(now(), agent, message, detail, true);
    },
    log(agent, message, detail) {
      const date = now();
      const safeMessage = record(date, agent, message, detail);
      const line = formatLine(date, agent, safeMessage);
      appendFileSync(path.join(runDir, "night-shift.log"), `${line}\n`);
      const shared = mirror ? formatLine(date, agent, `[${mirror.label}] ${safeMessage}`) : line;
      if (mirror) appendFileSync(path.join(mirror.dir, "night-shift.log"), `${shared}\n`);
      options.echo?.(shared);
    },
  };
}
