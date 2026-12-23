// A fleet: several targets in one night, one after another. SPEC.md section 21.
// Each target is a night of its own in runs/<night>/<target>/, with a share of the window and budget.
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DEFAULT_WORKERS, secretValues, type LoadedConfig } from "./config.ts";
import { checkDisk, DiskError, fullMessage, lowMessage } from "./disk.ts";
import { createNightLog } from "./log.ts";
import {
  moneySpent,
  NightRunningError,
  openNight,
  rankUnits,
  readJson,
  runNight,
  WRAP_UP_MS,
  nextOccurrence,
  writeJson,
  type NightOptions,
  type NightSlot,
} from "./night.ts";
import { writeFleetReport } from "./report/morningReport.ts";
import { restoreSharedLeftovers } from "./tools/mutantPatch.ts";
import type { Priority } from "./tools/sonar.ts";
import { createTracing } from "./tracing.ts";

const PRIORITY_POINTS: Record<Priority, number> = { high: 3, normal: 2, low: 1 };

export interface FleetView {
  name: string;
  weight: number;
  /** The config as a night of this target alone sees it. */
  config: LoadedConfig;
}

/** One view per target; a config with only `target` is one view of weight 1. */
export function fleetViews(config: LoadedConfig): FleetView[] {
  if (!config.targets) return [{ name: config.target.name, weight: 1, config }];
  return config.targets.map(({ target, weight, units, sonar, github }) => ({
    name: target.name,
    weight,
    config: { ...config, targets: undefined, target, units, sonar, github },
  }));
}

/**
 * A target's share of what is left, by weight among the targets still to run, so that what one does
 * not use goes to the next. The 45 minutes for wrapping up are split over all of them.
 */
export function allot(share: {
  now: number;
  /** When the night's window closes. */
  end: number;
  weight: number;
  /** The weights of this target and of those after it. */
  remainingWeight: number;
  totalWeight: number;
  budgetUsd: number;
  /** What all targets have spent, and what this one has of it. */
  spentUsd: number;
  ownSpentUsd: number;
}): NightSlot {
  const fraction = share.weight / share.remainingWeight;
  return {
    deadline: share.now + Math.max(0, share.end - share.now) * fraction,
    budgetUsd: share.ownSpentUsd + Math.max(0, share.budgetUsd - share.spentUsd) * fraction,
    wrapUpMs: (WRAP_UP_MS * share.weight) / share.totalWeight,
  };
}

interface FleetState {
  startedAt: number;
  finishedAt?: number;
  workers?: number;
  /** The targets by rank, decided once. */
  order?: string[];
  /** Kept, so that a restart does not give a target its time a second time. */
  slots?: Record<string, NightSlot>;
  /** Why a target did not run, or failed, in the latest run. */
  problems?: Record<string, string>;
}

/** By the sum of the unit priorities, highest first; equal sums keep the config's order. */
async function rank(views: FleetView[], fetch?: typeof globalThis.fetch): Promise<FleetView[]> {
  const scored = await Promise.all(
    views.map(async (view) => {
      const targetDir = path.resolve(view.config.rootDir, view.config.target.dir);
      const { ranked } = await rankUnits(view.config, targetDir, fetch);
      return { view, points: ranked.reduce((sum, unit) => sum + PRIORITY_POINTS[unit.priority], 0) };
    }),
  );
  return scored.sort((a, b) => b.points - a.points).map(({ view }) => view);
}

/** A model that one target used up is used up for the next one too. */
function shareQuota(nightDir: string, views: FleetView[], name: string): void {
  const merged: Record<string, number> = {};
  for (const view of views) {
    const saved = readJson<Record<string, number>>(path.join(nightDir, view.name, "quota.json"));
    for (const [model, until] of Object.entries(saved ?? {})) merged[model] = Math.max(until, merged[model] ?? 0);
  }
  if (Object.keys(merged).length === 0) return;
  mkdirSync(path.join(nightDir, name), { recursive: true });
  writeJson(path.join(nightDir, name, "quota.json"), merged);
}

/** The one morning report of the night, from the targets' folders. Also for rebuilding it. */
export function writeFleetNight(nightDir: string, config: LoadedConfig): { markdown: string; html: string } {
  const state = readJson<FleetState>(path.join(nightDir, "night.json"));
  const views = fleetViews(config);
  const order = state?.order ?? [];
  const place = (name: string) => (order.includes(name) ? order.indexOf(name) : order.length);
  const sections = views
    .sort((a, b) => place(a.name) - place(b.name))
    .map((view) => ({
      name: view.name,
      dir: path.join(nightDir, view.name),
      config: { ...view.config, budgetUsd: state?.slots?.[view.name]?.budgetUsd ?? config.budgetUsd },
      problem: state?.problems?.[view.name],
    }));
  return writeFleetReport(nightDir, config, sections);
}

/** As runNight, for a config with `targets`. */
export async function runFleet(options: NightOptions): Promise<"finished" | "stopped"> {
  const { config, signal } = options;
  const now = options.now ?? Date.now;
  const until = options.until ?? config.until;
  const runsDir = path.join(config.rootDir, "runs");
  const disk = await checkDisk(config, options.statfs);
  if (disk.level !== "ok") throw new DiskError(fullMessage(disk));
  const opened = openNight(runsDir, until, now(), config.workers ?? DEFAULT_WORKERS, options.night);
  const { night } = opened;
  const state: FleetState = opened.state;
  const nightDir = path.join(runsDir, night);
  const save = () => writeJson(path.join(nightDir, "night.json"), state);
  const log = createNightLog(nightDir, {
    now: () => new Date(now()),
    secrets: secretValues(config.env),
    echo: options.echo,
  });
  // One trace sink per process, whatever the number of targets.
  const tracing = createTracing(nightDir, config, log);
  let release: (() => void) | undefined;
  try {
    // Once for the whole fleet, not once per target.
    release = await options.attend?.(log);
    const views = fleetViews(config);
    const ranked = await rank(views, options.fetch);
    const known = (state.order ?? []).filter((name) => views.some((view) => view.name === name));
    state.order = [...known, ...ranked.map((view) => view.name).filter((name) => !known.includes(name))];
    state.slots ??= {};
    const problems: Record<string, string> = (state.problems = {});
    save();

    const targetDirs = views.map((view) => path.resolve(config.rootDir, view.config.target.dir));
    for (const file of await restoreSharedLeftovers(runsDir, targetDirs)) {
      log.log("system", `restored ${file}, left patched by a process that was stopped`);
    }

    const unitsOf = (view: FleetView) =>
      options.units?.filter((name) => view.config.units.some((unit) => unit.name === name));
    const dirOf = (view: FleetView) => path.join(nightDir, view.name);
    const finished = (view: FleetView) =>
      readJson<{ finishedAt?: number }>(path.join(dirOf(view), "night.json"))?.finishedAt !== undefined;
    const chosen = state.order
      .map((name) => views.find((view) => view.name === name)!)
      .filter((view) => unitsOf(view)?.length !== 0);
    log.log(
      "scout",
      `fleet of ${chosen.length} target(s), by rank: ${chosen.map((view) => `${view.name} (weight ${view.weight})`).join(", ")}`,
    );

    const failed: string[] = [];
    const end = nextOccurrence(state.startedAt, until);
    const totalWeight = chosen.reduce((sum, view) => sum + view.weight, 0);
    for (const [index, view] of chosen.entries()) {
      if (signal?.aborted) return "stopped";
      if (finished(view)) continue;
      const space = await checkDisk(config, options.statfs);
      if (space.level === "full") {
        log.log("system", fullMessage(space));
        return "stopped";
      }
      if (space.level === "low") {
        log.log("system", lowMessage(space));
        for (const later of chosen.slice(index).filter((each) => !finished(each))) {
          problems[later.name] = lowMessage(space);
        }
        save();
        break;
      }
      const slot = (state.slots[view.name] ??= allot({
        now: now(),
        end,
        weight: view.weight,
        remainingWeight: chosen.slice(index).reduce((sum, each) => sum + (finished(each) ? 0 : each.weight), 0),
        totalWeight,
        budgetUsd: options.budgetUsd ?? config.budgetUsd,
        spentUsd: views.reduce((sum, each) => sum + moneySpent(dirOf(each)), 0),
        ownSpentUsd: moneySpent(dirOf(view)),
      }));
      save();
      shareQuota(nightDir, views, view.name);
      const minutes = Math.round((slot.deadline - now()) / 60_000);
      log.log("system", `target ${view.name}: ${minutes} minutes and $${slot.budgetUsd.toFixed(2)}`);
      try {
        const fleet = { night, dir: dirOf(view), root: nightDir, name: view.name, slot, trace: tracing.sink };
        const target = { ...options, config: view.config, units: unitsOf(view), night, fleet, attend: undefined };
        const result = await runNight(target);
        if (result === "stopped") return "stopped";
      } catch (error) {
        if (error instanceof NightRunningError || error instanceof DiskError) throw error;
        // One target's trouble, such as a clone that fails, does not cost the others their night.
        const { message } = error as Error;
        log.log("system", `target ${view.name} failed: ${message}`);
        problems[view.name] = message;
        failed.push(view.name);
        // A later start gives it a new share.
        delete state.slots[view.name];
        save();
      }
    }

    if (options.finish) {
      writeFleetNight(nightDir, config);
      log.log("report", "morning report written");
    }
    if (failed.length > 0) throw new Error(`These targets failed: ${failed.join(", ")}. Run night again to retry them.`);
    if (views.every((view) => existsSync(dirOf(view)) && finished(view))) {
      state.finishedAt = now();
      save();
    }
    return "finished";
  } finally {
    release?.();
    await tracing.close();
  }
}
