// Free space where a night writes. SPEC.md section 8, "Disk space".
import { existsSync, realpathSync } from "node:fs";
import { statfs as nodeStatfs } from "node:fs/promises";
import path from "node:path";
import { DISK_DEFAULTS, type LoadedConfig } from "./config.ts";

const MB = 1024 * 1024;

/** The part of fs.promises.statfs that is used; tests fake it. */
export type Statfs = (dir: string) => Promise<{ bavail: number; bsize: number }>;

export interface Space {
  /** "runs" or a target's folder. */
  folder: string;
  drive: string;
  freeMb: number;
}

/** The free space on the drive of runs/ and on the drive of each target. */
export async function freeSpace(
  config: Pick<LoadedConfig, "rootDir" | "target" | "targets">,
  statfs: Statfs = (dir) => nodeStatfs(dir),
): Promise<Space[]> {
  const targets = config.targets?.map((each) => each.target.dir) ?? [config.target.dir];
  return Promise.all(
    ["runs", ...targets].map(async (folder) => {
      // Before the first night neither folder exists: ask about the nearest one that does.
      let dir = path.resolve(config.rootDir, folder);
      while (!existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
      // A junction can lead to another drive.
      const real = realpathSync.native(dir);
      const { bavail, bsize } = await statfs(real);
      return { folder, drive: path.parse(real).root, freeMb: Math.floor((bavail * bsize) / MB) };
    }),
  );
}

/** "low": wrap up. "full": stop, as even a report may not fit. */
export interface DiskState extends Space {
  level: "ok" | "low" | "full";
}

/** Judged by the drive with the least space. */
export async function checkDisk(config: LoadedConfig, statfs?: Statfs): Promise<DiskState> {
  const [least] = (await freeSpace(config, statfs)).sort((a, b) => a.freeMb - b.freeMb);
  const { minFreeMb, stopFreeMb } = config.disk ?? DISK_DEFAULTS;
  const level = least!.freeMb < stopFreeMb ? "full" : least!.freeMb < minFreeMb ? "low" : "ok";
  return { ...least!, level };
}

export const DISK_LOW = "disk low: ";

export const lowMessage = ({ freeMb, drive }: Space) => `${DISK_LOW}${freeMb} MB free on ${drive}, wrapping up`;

export const fullMessage = ({ freeMb, drive }: Space) =>
  `disk almost full: ${freeMb} MB free on ${drive}, stopped; free space and run night again`;

/** A night refused because there is not enough room to start it. */
export class DiskError extends Error {
  override name = "DiskError";
}
