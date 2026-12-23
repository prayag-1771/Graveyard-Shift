// The night's work queue: a thin wrapper over Omega's durable queue. See SPEC.md section 6.
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  createWorkQueue,
  WORK_PRIORITY_RANK,
  type LeasedWork,
  type WorkQueue,
  type WorkQueueItem,
  type WorkQueueItemPriority,
  type WorkQueueItemState,
} from "@future-agi/omega-core/harness-os-process-queue";
import type { UnitConfig } from "./config.ts";
import { mutantKey, type Mutant } from "./tools/stryker.ts";

export const LEASE_MS = 45_000;
export const HEARTBEAT_MS = 10_000;
export const JOB_KINDS = ["mutate-unit", "kill-mutant", "rescore-unit"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export function openQueue(
  nightDir: string,
  /** With `worker`, that worker's queue of kill-mutant jobs; without, the main one. */
  options: { leaseMs?: number; now?: () => number; worker?: number } = {},
): WorkQueue {
  return createWorkQueue({
    filePath: path.join(nightDir, options.worker === undefined ? "queue.jsonl" : `queue-w${options.worker}.jsonl`),
    leaseVisibilityMs: options.leaseMs ?? LEASE_MS,
    ...(options.now && { now: options.now }),
  });
}

/** The jobs in every queue of a night; creates no file. */
export function readQueueItems(nightDir: string): WorkQueueItem[] {
  if (!existsSync(nightDir)) return [];
  return readdirSync(nightDir)
    .map((name) => /^queue(?:-w(\d+))?\.jsonl$/.exec(name))
    .filter((match) => match !== null)
    .flatMap((match) => {
      const queue = openQueue(nightDir, { ...(match[1] !== undefined && { worker: Number(match[1]) }) });
      const items = queue.list();
      queue.close?.();
      return items;
    });
}

/**
 * Adds the job unless the night already has one with this key, in any state. The queue itself
 * would accept a dead job's key again, which would give it a fresh set of attempts.
 */
function enqueue(
  queue: WorkQueue,
  kind: JobKind,
  key: string,
  payload: object,
  priority: WorkQueueItemPriority,
  maxAttempts?: number,
): boolean {
  if (queue.list().some((item) => item.idempotencyKey === key)) return false;
  // Payloads are plain data; the round trip gives the queue its JSON type.
  queue.enqueue({
    kind,
    idempotencyKey: key,
    priority,
    payload: JSON.parse(JSON.stringify(payload)),
    ...(maxAttempts !== undefined && { maxAttempts }),
  });
  return true;
}

/** A "rescan" leaves out the mutants the ledger knows to be equivalent. */
export type ScanJob = "full" | "rescan";

export function enqueueMutateUnit(
  queue: WorkQueue,
  unit: UnitConfig,
  priority: WorkQueueItemPriority,
  scan: ScanJob = "full",
  /** Of the base branch as the night started; the ledger's unit scan records them. */
  hashes?: { sourceHash: string; testsHash: string },
): boolean {
  return enqueue(queue, "mutate-unit", `unit:${unit.source}`, { unit, scan, ...hashes }, priority);
}

export function enqueueKillMutant(
  queue: WorkQueue,
  unit: UnitConfig,
  mutant: Mutant,
  priority: WorkQueueItemPriority,
): boolean {
  // Omega dead-letters when attempts exceed maxAttempts, so 2 gives a mutant 3 runs.
  return enqueue(queue, "kill-mutant", mutantKey(mutant), { unit, mutant }, priority, 2);
}

export function enqueueRescoreUnit(queue: WorkQueue, unit: UnitConfig): boolean {
  return enqueue(queue, "rescore-unit", `rescore:${unit.source}`, { unit }, "low");
}

export const unitOf = (item: WorkQueueItem) => item.payload.unit as unknown as UnitConfig;
export const mutantOf = (item: WorkQueueItem) => item.payload.mutant as unknown as Mutant;

/** A short name for logs. */
export function jobLabel(item: WorkQueueItem): string {
  const { name } = unitOf(item);
  if (item.kind !== "kill-mutant") return `${item.kind} ${name}`;
  const mutant = mutantOf(item);
  const { line, column } = mutant.location.start;
  // The column too: one line can hold several mutants with the same mutator.
  return `${name} ${mutant.mutatorName} at L${line}:${column}`;
}

/** The pid recorded in a held lease's fence. */
export const holderPid = (item: WorkQueueItem) => String(item.leaseFence?.pid ?? "unknown");

const startedAt = new Date().toISOString();

/**
 * Leases the strongest ready job among `kinds`, oldest first within a priority. Omega's lease()
 * filters by one kind only, so the job is picked here and leased by its key.
 */
export function leaseNext(
  queue: WorkQueue,
  kinds: readonly string[],
  now: number,
  accepts: (item: WorkQueueItem) => boolean = () => true,
): LeasedWork | undefined {
  const [next] = queue
    .list({ state: "queued" })
    .filter((item) => kinds.includes(item.kind) && (item.notBefore ?? 0) <= now && accepts(item))
    .sort((a, b) => WORK_PRIORITY_RANK[a.priority] - WORK_PRIORITY_RANK[b.priority]);
  if (next === undefined) return undefined;
  return queue.lease("night-worker", {
    idempotencyKey: next.idempotencyKey,
    fenceFor: () => ({ pid: process.pid, startedAt }),
  });
}

/** Renews the lease until the returned function is called, or until the lease is lost. */
export function startHeartbeat(
  queue: WorkQueue,
  leaseId: string,
  onLost: (error: Error) => void,
  intervalMs = HEARTBEAT_MS,
): () => void {
  const timer = setInterval(() => {
    try {
      queue.renewLease(leaseId);
    } catch (error) {
      clearInterval(timer);
      onLost(error as Error);
    }
  }, intervalMs);
  return () => clearInterval(timer);
}

export type Counts = Partial<Record<JobKind, Partial<Record<WorkQueueItemState, number>>>>;

export function countJobs(queue: Pick<WorkQueue, "list">): Counts {
  const counts: Counts = {};
  for (const item of queue.list()) {
    const states = (counts[item.kind as JobKind] ??= {});
    states[item.state] = (states[item.state] ?? 0) + 1;
  }
  return counts;
}
