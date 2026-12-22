// night-shift.log (human) and events.jsonl (machine). See SPEC.md section 12.
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

export type Agent = "scout" | "mutator" | "hunter" | "triage" | "sonar" | "report" | "system";

export interface NightLog {
  log(agent: Agent, message: string, detail?: Record<string, unknown>): void;
}

/** Local time as HH:MM. */
export function formatTime(date: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

export function formatLine(date: Date, agent: Agent, message: string): string {
  // One event is one line, whatever the message holds.
  return `${formatTime(date)} ${agent.padEnd(8)} ${message.replace(/[\r\n]+/g, " ")}`;
}

export function createNightLog(
  runDir: string,
  options: { now?: () => Date; secrets?: string[]; echo?: (line: string) => void } = {},
): NightLog {
  const now = options.now ?? (() => new Date());
  const secrets = options.secrets?.filter((secret) => secret !== "") ?? [];
  const redact = (text: string) => secrets.reduce((out, secret) => out.replaceAll(secret, "[redacted]"), text);
  mkdirSync(runDir, { recursive: true });

  return {
    log(agent, message, detail) {
      const date = now();
      const safeMessage = redact(message);
      const event = { time: date.toISOString(), agent, message: safeMessage, ...(detail && { detail }) };
      const json = JSON.stringify(event, (_key, value: unknown) => (typeof value === "string" ? redact(value) : value));
      // Each append is a single write of one whole line.
      appendFileSync(path.join(runDir, "events.jsonl"), `${json}\n`);
      const line = formatLine(date, agent, safeMessage);
      appendFileSync(path.join(runDir, "night-shift.log"), `${line}\n`);
      options.echo?.(line);
    },
  };
}
