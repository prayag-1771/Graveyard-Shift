// The dashboard's HTTP server. It only reads: events.jsonl is appended to, never replaced, so
// reading it cannot get in the way of the night that is writing it. SPEC.md section 20.
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DISK_DEFAULTS, type LoadedConfig } from "../config.ts";
import { freeSpace, type Statfs } from "../disk.ts";
import { listNights, moneySpent } from "../night.ts";
import { PAGE } from "./page.ts";
import { summarize } from "./summary.ts";

export const HOST = "127.0.0.1";
export const DEFAULT_PORT = 4321;
const POLL_MS = 1000;
const MAX_CHUNK = 1024 * 1024;

export interface DashboardOptions {
  config: LoadedConfig;
  /** runs/<night>; without it, always the latest dated night. */
  night?: string;
  port?: number;
  /** Only 127.0.0.1 is accepted. */
  host?: string;
  pollMs?: number;
  now?: () => number;
  statfs?: Statfs;
}

export interface Dashboard {
  url: string;
  close(): Promise<void>;
}

function readOrEmpty(file: string): Buffer {
  try {
    return readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return Buffer.alloc(0);
    throw error;
  }
}

/** The whole lines after `offset`, and where the next read starts. */
function readLines(file: string, offset: number): { lines: { text: string; end: number }[]; offset: number } {
  let handle: number;
  try {
    handle = openSync(file, "r");
  } catch {
    return { lines: [], offset };
  }
  try {
    const { size } = fstatSync(handle);
    // A file that shrank was written anew.
    let at = size < offset ? 0 : offset;
    const buffer = Buffer.alloc(Math.min(size - at, MAX_CHUNK));
    const read = readSync(handle, buffer, 0, buffer.length, at);
    const lines: { text: string; end: number }[] = [];
    let start = 0;
    for (let next = buffer.indexOf(10); next >= 0 && next < read; next = buffer.indexOf(10, start)) {
      lines.push({ text: buffer.toString("utf8", start, next), end: at + next + 1 });
      start = next + 1;
    }
    // A line longer than a chunk is passed over rather than read for ever.
    at += start === 0 && read === MAX_CHUNK ? read : start;
    return { lines, offset: at };
  } finally {
    closeSync(handle);
  }
}

export async function startDashboard(options: DashboardOptions): Promise<Dashboard> {
  const host = options.host ?? HOST;
  if (host !== HOST) throw new Error(`The dashboard binds to ${HOST} only, not ${host}`);
  const { config } = options;
  const now = options.now ?? Date.now;
  const runsDir = path.join(config.rootDir, "runs");
  const current = () => options.night ?? listNights(runsDir).at(-1);
  const eventsFile = (night: string) => path.join(runsDir, night, "events.jsonl");

  async function summary() {
    const night = current();
    const nightDir = night === undefined ? undefined : path.join(runsDir, night);
    const disk = await freeSpace(config, options.statfs).catch(() => []);
    const text = night === undefined ? "" : readOrEmpty(eventsFile(night)).toString("utf8");
    const spentUsd = nightDir === undefined ? 0 : moneySpent(nightDir);
    return {
      night: night ?? null,
      ...summarize(text, { now: now(), budgetUsd: config.budgetUsd, spentUsd }),
      disk,
      minFreeMb: (config.disk ?? DISK_DEFAULTS).minFreeMb,
    };
  }

  /** Sends each line appended from now on; a client that reconnects carries on where it was. */
  function events(request: IncomingMessage, response: ServerResponse) {
    let night = current();
    const [, seenNight, seenOffset] = /^([\w-]+):(\d+)$/.exec(String(request.headers["last-event-id"] ?? "")) ?? [];
    let offset =
      night === undefined
        ? 0
        : seenNight === night
          ? Number(seenOffset)
          : readOrEmpty(eventsFile(night)).lastIndexOf(10) + 1;
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    response.write(": connected\n\n");
    const timer = setInterval(() => {
      try {
        // A client that reads too slowly is not given more until it has caught up.
        if (response.writableNeedDrain) return;
        const latest = current();
        if (latest !== night) [night, offset] = [latest, 0];
        if (night === undefined) return;
        const read = readLines(eventsFile(night), offset);
        offset = read.offset;
        for (const line of read.lines) response.write(`id: ${night}:${line.end}\ndata: ${line.text}\n\n`);
      } catch {
        // The next poll tries again.
      }
    }, options.pollMs ?? POLL_MS);
    response.on("close", () => clearInterval(timer));
  }

  let allowed: string[] = [];
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const send = (status: number, type: string, body: string) => {
      response.writeHead(status, {
        "content-type": `${type}; charset=utf-8`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
      });
      response.end(body);
    };
    // Another site's page can reach 127.0.0.1 under its own host name (DNS rebinding).
    if (!allowed.includes(request.headers.host ?? "")) return send(403, "text/plain", "forbidden\n");
    if (request.method !== "GET") return send(405, "text/plain", "only GET\n");
    const route = (request.url ?? "").split("?")[0];
    if (route === "/") return send(200, "text/html", PAGE);
    if (route === "/summary") return send(200, "application/json", JSON.stringify(await summary()));
    if (route === "/events") return events(request, response);
    return send(404, "text/plain", "not found\n");
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? DEFAULT_PORT, host, () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  allowed = [`${HOST}:${port}`, `localhost:${port}`];
  return {
    url: `http://${HOST}:${port}/`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
