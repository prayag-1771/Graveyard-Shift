// What the dashboard shows, built from the lines of events.jsonl. SPEC.md section 20.
// Nights from before the notes were written are read from their log messages, as far as those go.
import type { Counts, JobKind } from "../queue.ts";

const LOG_LINES = 50;
const LIST_LIMIT = 50;

interface Event {
  time: string;
  agent: string;
  message: string;
  detail?: Record<string, any>;
  note?: boolean;
  /** Set in a fleet's log: which target the line is about. */
  target?: string;
}

export interface Lane {
  /** "supervisor" or "w<n>". */
  name: string;
  /** The job it is running; absent when idle. */
  job?: string;
  step?: number;
  of?: number;
  stepName?: string;
  since?: string;
}

export interface UnitRow {
  name: string;
  survivors?: number;
  killed: number;
  equivalent: number;
  dead: number;
  before?: number;
  after?: number;
}

export interface Summary {
  status: "empty" | "running" | "ended";
  startedAt?: string;
  lastEventAt?: string;
  elapsedMs: number;
  kills: number;
  spentUsd: number;
  budgetUsd: number;
  counts: Counts;
  /** True when the counts are worked out from log messages, so they are approximate. */
  countsDerived: boolean;
  workers: Lane[];
  killsOverTime: { time: string; total: number; label: string }[];
  units: UnitRow[];
  restarts: { time: string; resumed: string[] }[];
  witnesses: { time: string; label: string; case: string }[];
  reviews: { time: string; label: string; verdict: string; detail: string }[];
  modelsUsedUp: { time: string; model: string; what: string; until: string }[];
  deferrals: { outage: number; rateLimit: number; other: number; recent: { time: string; message: string }[] };
  log: { time: string; agent: string; message: string }[];
}

/** A kill can leave a torn line, and the night may be in the middle of writing the last one. */
function parse(text: string): Event[] {
  return text.split("\n").flatMap((line) => {
    try {
      const event = JSON.parse(line) as Event;
      return typeof event?.message === "string" && typeof event.time === "string" ? [event] : [];
    } catch {
      return [];
    }
  });
}

// Nights from before the column was added have none.
const LABEL = "(.+? at L\\d+(?::\\d+)?)";
const PATTERNS = {
  killed: new RegExp(`^killed ${LABEL} \\(test passes`),
  equivalent: new RegExp(`^equivalent ${LABEL}: `),
  failed: /^failed (.+?) \(gave up, needs you\): /,
  expired: /^lease expired on (.+?): no attempts left/,
  witness: new RegExp(`^witness for ${LABEL}: (.*)$`),
  review: new RegExp(`^review of ${LABEL}: (approve|revise)$`),
  skipped: new RegExp(`^review skipped for ${LABEL}: (.*)$`),
  scanned: /^(\S+): \d+ mutants, (\d+) survived \(score ([\d.]+)%\)/,
  rescored: /^(\S+): score ([\d.]+)% -> ([\d.]+)% with/,
  scan: /^(\S+): (full scan|rescan|retry)\b/,
  retried: /re-enqueued (\d+) never attempted, (\d+) killed but not on the base branch, (\d+) dead/,
  usedUp: /^(\S+) used up its (daily quota|allowance) until (\d\d:\d\d)/,
  deferred: /^\S+ (unavailable|rate-limited|out of allowance), retrying in \d+ s$/,
  resumed: /^picked up again from (step \d+ of \d+ \(\w+\) for .*)$/,
  workerName: /(?:^worker w|-w)(\d+)\b/,
};

export function summarize(
  text: string,
  options: { now: number; budgetUsd: number; /** For a night with no spend notes. */ spentUsd?: number },
): Summary {
  const events = parse(text);
  const units = new Map<string, UnitRow>();
  /** The target of the line being read; a fleet's units are told apart by it. */
  let target: string | undefined;
  const scoped = (name: string) => (target === undefined ? name : `${target}/${name}`);
  const unit = (short: string) => {
    const name = scoped(short);
    let row = units.get(name);
    if (!row) units.set(name, (row = { name, killed: 0, equivalent: 0, dead: 0 }));
    return row;
  };
  const lanes = new Map<string, Lane>([["supervisor", { name: "supervisor" }]]);
  const lane = (worker: unknown) => {
    const name = typeof worker === "number" ? `w${worker}` : "supervisor";
    let found = lanes.get(name);
    if (!found) lanes.set(name, (found = { name }));
    return found;
  };
  const idle = () => {
    for (const name of lanes.keys()) lanes.set(name, { name });
  };

  const killsOverTime: Summary["killsOverTime"] = [];
  const restarts: Summary["restarts"] = [];
  const witnesses: Summary["witnesses"] = [];
  const reviews: Summary["reviews"] = [];
  const modelsUsedUp: Summary["modelsUsedUp"] = [];
  const noted: { time: string; message: string; error?: string }[] = [];
  const logged: { time: string; message: string }[] = [];
  const log: Summary["log"] = [];
  /** A mutant's verdict, by its key, so that entering it twice counts once. */
  const verdicts = new Set<string>();
  const deadUnitJobs = new Set<string>();
  const scanning = new Set<string>();
  const rescored = new Set<string>();
  // By target, as each counts its own queue and spend.
  const countsBy = new Map<string | undefined, Counts>();
  const spentBy = new Map<string | undefined, number>();
  let budgetUsd = options.budgetUsd;
  let ended = false;

  const verdict = (kind: "killed" | "equivalent" | "dead", label: string, event: Event) => {
    const id = scoped(String(event.detail?.key ?? `${label} ${event.time}`));
    if (verdicts.has(id)) return false;
    verdicts.add(id);
    unit(label.split(" ")[0]!)[kind]++;
    return true;
  };
  const gaveUp = (label: string, event: Event) => {
    if (/^(mutate|rescore)-unit /.test(label)) deadUnitJobs.add(label);
    else verdict("dead", label, event);
  };

  for (const event of events) {
    const { time, message, detail } = event;
    target = event.target;
    if (event.note) {
      if (detail?.event === "start") {
        ended = false;
        idle();
        // A fleet's note has one target's share, not the night's budget.
        if (target === undefined) budgetUsd = Number(detail.budgetUsd ?? budgetUsd);
        for (let worker = 0; worker < Number(detail.workers ?? 0); worker++) lane(worker);
      } else if (detail?.event === "end") {
        ended = true;
        idle();
      } else if (detail?.event === "counts") {
        countsBy.set(target, detail.counts as Counts);
      } else if (detail?.event === "spend") {
        spentBy.set(target, Number(detail.totalUsd));
      } else if (detail?.event === "job") {
        const found = lane(detail.worker);
        const next = detail.state === "started" ? { job: String(detail.label), since: time } : {};
        lanes.set(found.name, { name: found.name, ...next });
      } else if (detail?.event === "step") {
        Object.assign(lane(detail.worker), { step: detail.step, of: detail.of, stepName: detail.name, since: time });
      } else if (detail?.event === "deferral") {
        noted.push({ time, message, error: String(detail.error) });
      }
      continue;
    }

    log.push({ time, agent: event.agent, message });
    // Every start of a night process says this.
    if (message.startsWith("tracing to ")) {
      ended = false;
      idle();
    }
    if (message === "process stopped" || message === "morning report written" || message.startsWith("disk almost full")) {
      ended = true;
      idle();
    }
    const workerName = PATTERNS.workerName.exec(message);
    if (event.agent === "system" && workerName) lane(Number(workerName[1]));

    let match: RegExpExecArray | null;
    if (message.startsWith("restart: ")) {
      ended = false;
      restarts.push({ time, resumed: [] });
    } else if ((match = PATTERNS.resumed.exec(message))) {
      restarts.at(-1)?.resumed.push(match[1]!);
    } else if ((match = PATTERNS.killed.exec(message))) {
      if (verdict("killed", match[1]!, event)) {
        killsOverTime.push({ time, total: killsOverTime.length + 1, label: match[1]! });
      }
    } else if (message.startsWith("already killed by tonight's tests: ") && typeof detail?.label === "string") {
      if (verdict("killed", detail.label, event)) {
        killsOverTime.push({ time, total: killsOverTime.length + 1, label: detail.label });
      }
    } else if ((match = PATTERNS.equivalent.exec(message))) {
      verdict("equivalent", match[1]!, event);
    } else if ((match = PATTERNS.failed.exec(message) ?? PATTERNS.expired.exec(message))) {
      gaveUp(match[1]!, event);
    } else if ((match = PATTERNS.witness.exec(message))) {
      witnesses.push({ time, label: match[1]!, case: match[2]! });
    } else if ((match = PATTERNS.review.exec(message))) {
      reviews.push({ time, label: match[1]!, verdict: match[2]!, detail: String(detail?.review?.notes ?? "") });
    } else if ((match = PATTERNS.skipped.exec(message))) {
      reviews.push({ time, label: match[1]!, verdict: "skipped", detail: match[2]! });
    } else if ((match = PATTERNS.scanned.exec(message))) {
      Object.assign(unit(match[1]!), { survivors: Number(match[2]), before: Number(match[3]) });
      scanning.delete(scoped(match[1]!));
    } else if ((match = PATTERNS.rescored.exec(message))) {
      Object.assign(unit(match[1]!), { before: Number(match[2]), after: Number(match[3]) });
      rescored.add(scoped(match[1]!));
    } else if ((match = PATTERNS.scan.exec(message))) {
      const row = unit(match[1]!);
      const retried = PATTERNS.retried.exec(message);
      if (retried) row.survivors = Number(retried[1]) + Number(retried[2]) + Number(retried[3]);
      else if (match[2] !== "retry") scanning.add(scoped(match[1]!));
    } else if ((match = PATTERNS.usedUp.exec(message))) {
      modelsUsedUp.push({ time, model: match[1]!, what: match[2]!, until: match[3]! });
    } else if (PATTERNS.deferred.test(message)) {
      logged.push({ time, message });
    }
  }

  const rows = [...units.values()];
  const kills = killsOverTime.length;
  const countsDerived = countsBy.size === 0;
  let counts: Counts = {};
  for (const each of countsBy.values()) {
    for (const [kind, states] of Object.entries(each) as [JobKind, Record<string, number>][]) {
      const sum = (counts[kind] ??= {}) as Record<string, number>;
      for (const [state, n] of Object.entries(states)) sum[state] = (sum[state] ?? 0) + n;
    }
  }
  if (countsDerived) {
    const states = (entries: [string, number][]) => Object.fromEntries(entries.filter(([, n]) => n > 0));
    const sum = (of: (row: UnitRow) => number) => rows.reduce((total, row) => total + of(row), 0);
    const dead = (kind: JobKind) => [...deadUnitJobs].filter((label) => label.startsWith(`${kind} `)).length;
    counts = {
      "mutate-unit": states([
        ["done", rows.filter((row) => row.before !== undefined).length],
        ["queued", scanning.size - dead("mutate-unit")],
        ["dead", dead("mutate-unit")],
      ]),
      "kill-mutant": states([
        ["done", sum((row) => row.killed + row.equivalent)],
        ["queued", sum((row) => Math.max(0, (row.survivors ?? 0) - row.killed - row.equivalent - row.dead))],
        ["dead", sum((row) => row.dead)],
      ]),
      "rescore-unit": states([
        ["done", rescored.size],
        ["dead", dead("rescore-unit")],
      ]),
    };
  }

  // Notes have every deferral; the log has one line a minute per model.
  const deferred = noted.length > 0 ? noted : logged;
  const kindOf = ({ message, error }: (typeof noted)[number]) =>
    error === "OutageError" || / unavailable,/.test(message)
      ? "outage"
      : error === "RateLimitError" || / rate-limited,/.test(message)
        ? "rateLimit"
        : "other";
  const startedAt = events[0]?.time;
  const lastEventAt = events.at(-1)?.time;
  const end = ended ? Date.parse(lastEventAt!) : options.now;

  return {
    status: events.length === 0 ? "empty" : ended ? "ended" : "running",
    startedAt,
    lastEventAt,
    elapsedMs: startedAt === undefined ? 0 : Math.max(0, end - Date.parse(startedAt)),
    kills,
    spentUsd: spentBy.size > 0 ? [...spentBy.values()].reduce((a, b) => a + b, 0) : (options.spentUsd ?? 0),
    budgetUsd,
    counts,
    countsDerived,
    workers: [...lanes.values()].sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true })),
    killsOverTime,
    units: rows,
    restarts,
    witnesses: witnesses.slice(-LIST_LIMIT),
    reviews: reviews.slice(-LIST_LIMIT),
    modelsUsedUp,
    deferrals: {
      outage: deferred.filter((each) => kindOf(each) === "outage").length,
      rateLimit: deferred.filter((each) => kindOf(each) === "rateLimit").length,
      other: deferred.filter((each) => kindOf(each) === "other").length,
      recent: deferred.slice(-10).map(({ time, message }) => ({ time, message })),
    },
    log: log.slice(-LOG_LINES),
  };
}
