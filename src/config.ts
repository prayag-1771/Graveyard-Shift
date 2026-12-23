// Loads graveyard.config.json and .env, and validates every field the spec uses.
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { safeText } from "./log.ts";

export interface TargetConfig {
  name: string;
  repo: string;
  upstream: string;
  dir: string;
  baseBranch: string;
  nightBranchPrefix: string;
  install: string;
  testCommand: string;
  /** The target's linter, run on a graveyard file as testCommand is; {files} stands for the file. */
  lintCommand?: string;
  /** Runs before lintCommand and may change only the graveyard file. */
  lintFixCommand?: string;
  graveyardFile: string;
  verifyEnv: Record<string, string>[];
  /** The mutation engine; absent means stryker. */
  engine?: "stryker" | "mutmut";
}

export interface StrykerConfig {
  concurrency: number;
  timeoutMs: number;
  unitTimeoutMinutes: number;
}

export interface UnitConfig {
  name: string;
  source: string;
  tests: string[];
}

export type Writer = "tirion" | "omega";

/** One step of the writer ladder. */
export const RUNGS = ["tirion", "omega:writer", "omega:writerStrong"] as const;
export type Rung = (typeof RUNGS)[number];

export interface SonarConfig {
  cloud: "eu" | "us";
  organization: string;
  projectKey: string;
  complexityThreshold: number;
}

/** USD per million tokens, as Omega's price table takes it. */
export interface ModelPrice {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

/** A model, or models tried in order. "tirion" may stand for one in triage. */
export type ModelChoice = string | string[];

export const modelList = (choice: ModelChoice): string[] => (Array.isArray(choice) ? choice : [choice]);

export interface ModelsConfig {
  triage: ModelChoice;
  writer: ModelChoice;
  writerStrong?: ModelChoice;
  /** Absent means no witness search. */
  prober?: ModelChoice;
  /** The Omega reviewer of tests; absent means there is none. */
  reviewer?: ModelChoice;
  /** By "provider:model". Without a price a model's spend cannot be counted in USD. */
  prices?: Record<string, ModelPrice>;
}

/** The model the Tirion writer uses; the matching environment variables win. */
export interface TirionConfig {
  providerProfile?: string;
  baseModel?: string;
}

export interface DiskConfig {
  /** Below this a night wraps up, and none starts. */
  minFreeMb: number;
  /** Below this a night stops at once. */
  stopFreeMb: number;
}

export const DISK_DEFAULTS: DiskConfig = { minFreeMb: 1024, stopFreeMb: 256 };

export interface WitnessConfig {
  rounds: number;
  /** The limit for one probe run. */
  timeoutMs: number;
  /** Probe cases without a difference that an equivalent verdict needs. */
  minCases: number;
}

export const WITNESS_DEFAULTS: WitnessConfig = { rounds: 3, timeoutMs: 120_000, minCases: 10 };

export const DEFAULT_WORKERS = 2;

/** One entry of `targets`: a target with its own units, SonarQube project and GitHub repository. */
export interface FleetTargetConfig {
  target: TargetConfig;
  /** Its part of the night's window and budget. */
  weight: number;
  units: UnitConfig[];
  sonar?: SonarConfig;
  github: { owner: string; repo: string };
}

export interface GraveyardConfig {
  /** Parallel workers; absent means DEFAULT_WORKERS. */
  workers?: number;
  /** false lets the machine sleep during a night; absent means true. */
  awake?: boolean;
  /** Absent means WITNESS_DEFAULTS. */
  witness?: WitnessConfig;
  /** Absent means DISK_DEFAULTS. */
  disk?: DiskConfig;
  /** A fleet; `target`, `units`, `sonar` and `github` are then those of its first entry. */
  targets?: FleetTargetConfig[];
  target: TargetConfig;
  stryker: StrykerConfig;
  units: UnitConfig[];
  writer: Writer;
  tirion?: TirionConfig;
  /** The writer of each attempt; absent means `writer` for every one. */
  ladder?: Rung[];
  /** Absent means dead mutants are retried after 7 days. */
  ledger?: { retryDeadAfterDays: number };
  /** captureContent sends prompts and code to Future AGI; absent means false. */
  tracing?: { captureContent: boolean };
  models: ModelsConfig;
  budgetUsd: number;
  until: string;
  /** Absent means SonarQube is not configured: units are ranked by line count. */
  sonar?: SonarConfig;
  github: { owner: string; repo: string };
}

export type Env = Record<string, string | undefined>;

export interface LoadedConfig extends GraveyardConfig {
  rootDir: string;
  /** Values from .env overlaid with the process environment. */
  env: Env;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** Parses KEY=VALUE lines. Blank lines and lines starting with # are ignored. */
export function parseEnv(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const equals = line.indexOf("=");
    const key = line.slice(0, Math.max(equals, 0)).trim();
    if (!/^[A-Za-z_]\w*$/.test(key)) {
      // The line is not echoed: it may hold a secret.
      throw new ConfigError(`.env line ${index + 1}: expected KEY=VALUE`);
    }
    let value = line.slice(equals + 1).trim();
    const quote = value[0];
    if (value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote)) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/** Values of variables that look like secrets, so they can be kept out of logs. */
export function secretValues(env: Env): string[] {
  return Object.entries(env)
    .filter(([key]) => /(TOKEN|KEY|SECRET|PASSWORD)$/i.test(key))
    .map(([, value]) => value ?? "")
    .filter((value) => value.length >= 6);
}

type Obj = Record<string, unknown>;

function isObject(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Collects every problem, so one run reports them all. */
class Validator {
  errors: string[] = [];

  fail(field: string, expected: string, value: unknown): void {
    this.errors.push(value === undefined ? `${field}: missing (expected ${expected})` : `${field}: expected ${expected}`);
  }

  object(value: unknown, field: string): Obj {
    if (isObject(value)) return value;
    this.fail(field, "an object", value);
    return {};
  }

  array(value: unknown, field: string): unknown[] {
    if (Array.isArray(value) && value.length > 0) return value;
    this.fail(field, "a non-empty array", value);
    return [];
  }

  string(value: unknown, field: string): string {
    if (typeof value === "string" && value.trim() !== "") return value;
    this.fail(field, "a non-empty string", value);
    return "";
  }

  matching(value: unknown, field: string, pattern: RegExp, expected: string): string {
    if (typeof value === "string" && pattern.test(value)) return value;
    this.fail(field, expected, value);
    return "";
  }

  positive(value: unknown, field: string): number {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
    this.fail(field, "a positive number", value);
    return 0;
  }

  positiveInteger(value: unknown, field: string): number {
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
    this.fail(field, "a positive integer", value);
    return 0;
  }

  oneOf<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
    const found = allowed.find((item) => item === value);
    if (found !== undefined) return found;
    this.fail(field, allowed.map((item) => `"${item}"`).join(" or "), value);
    return allowed[0]!;
  }

  /** A path that stays inside the directory it is relative to. */
  relativePath(value: unknown, field: string): string {
    const text = this.string(value, field);
    if (text && (path.posix.isAbsolute(text) || path.win32.isAbsolute(text) || text.split(/[\\/]/).includes(".."))) {
      this.errors.push(`${field}: must be a relative path without ".."`);
    }
    return text;
  }
}

function readTarget(v: Validator, value: unknown, at = "target"): TargetConfig {
  const t = v.object(value, at);
  const testCommand = v.matching(t.testCommand, `${at}.testCommand`, /\{tests\}/, 'a command containing "{tests}"');
  const engine = t.engine === undefined ? undefined : v.oneOf(t.engine, `${at}.engine`, ["stryker", "mutmut"]);
  const lint: Pick<TargetConfig, "lintCommand" | "lintFixCommand"> = {};
  for (const key of ["lintCommand", "lintFixCommand"] as const) {
    if (t[key] !== undefined) lint[key] = v.matching(t[key], `${at}.${key}`, /\{files\}/, 'a command containing "{files}"');
  }
  // pytest finds a Python graveyard file by its name, which therefore has a default.
  const named = t.graveyardFile ?? (engine === "mutmut" ? "{testDir}/test_{name}_graveyard.py" : undefined);
  const graveyardFile = v.matching(named, `${at}.graveyardFile`, /\{name\}/, 'a path containing "{name}"');
  if (engine === "mutmut" && graveyardFile && !/(^|\/)test_[^/]*\.py$/.test(graveyardFile)) {
    v.errors.push(`${at}.graveyardFile: for mutmut the file name must be test_....py`);
  }
  const verifyEnv = v.array(t.verifyEnv, `${at}.verifyEnv`).map((entry, i) => {
    const vars = v.object(entry, `${at}.verifyEnv[${i}]`);
    for (const [key, item] of Object.entries(vars)) {
      if (typeof item !== "string") v.fail(`${at}.verifyEnv[${i}].${key}`, "a string", item);
    }
    return vars as Record<string, string>;
  });
  // The name is also a folder under state/.
  if (typeof t.name === "string" && /[\\/]|^\.\.?$/.test(t.name)) v.errors.push(`${at}.name: must not be a path`);
  return {
    name: v.string(t.name, `${at}.name`),
    repo: v.string(t.repo, `${at}.repo`),
    upstream: v.string(t.upstream, `${at}.upstream`),
    dir: v.relativePath(t.dir, `${at}.dir`),
    baseBranch: v.string(t.baseBranch, `${at}.baseBranch`),
    nightBranchPrefix: v.string(t.nightBranchPrefix, `${at}.nightBranchPrefix`),
    install: v.string(t.install, `${at}.install`),
    testCommand,
    ...lint,
    graveyardFile,
    verifyEnv,
    ...(engine && { engine }),
  };
}

function readUnits(v: Validator, value: unknown, at = "units"): UnitConfig[] {
  const names = new Set<string>();
  const sources = new Set<string>();
  return v.array(value, at).map((entry, i) => {
    const field = `${at}[${i}]`;
    const u = v.object(entry, field);
    const unit = {
      name: v.string(u.name, `${field}.name`),
      source: v.relativePath(u.source, `${field}.source`),
      tests: v.array(u.tests, `${field}.tests`).map((test, j) => v.relativePath(test, `${field}.tests[${j}]`)),
    };
    // Names label the logs; sources key the queue jobs. Both must be unique.
    if (unit.name && names.has(unit.name)) v.errors.push(`${field}.name: duplicate unit "${unit.name}"`);
    if (unit.source && sources.has(unit.source)) v.errors.push(`${field}.source: duplicate source "${unit.source}"`);
    names.add(unit.name);
    sources.add(unit.source);
    return unit;
  });
}

function readSonar(v: Validator, value: unknown, at = "sonar"): SonarConfig {
  const s = v.object(value, at);
  return {
    cloud: v.oneOf(s.cloud, `${at}.cloud`, ["eu", "us"]),
    organization: v.string(s.organization, `${at}.organization`),
    projectKey: v.string(s.projectKey, `${at}.projectKey`),
    complexityThreshold:
      s.complexityThreshold === undefined ? 25 : v.positive(s.complexityThreshold, `${at}.complexityThreshold`),
  };
}

function readGithub(v: Validator, value: unknown, at = "github"): { owner: string; repo: string } {
  const github = v.object(value, at);
  return { owner: v.string(github.owner, `${at}.owner`), repo: v.string(github.repo, `${at}.repo`) };
}

/**
 * The entries of `targets`. The top-level `sonar` gives each its cloud, organization and
 * threshold; the project key is its own.
 */
function readTargets(v: Validator, raw: Obj): FleetTargetConfig[] {
  for (const key of ["target", "units", "github"]) {
    if (raw[key] !== undefined) v.errors.push(`${key}: belongs in each entry of targets`);
  }
  const shared = isObject(raw.sonar) ? { ...raw.sonar, projectKey: undefined } : {};
  const targets = v.array(raw.targets, "targets").map((value, i) => {
    const at = `targets[${i}]`;
    const entry = v.object(value, at);
    const target = readTarget(v, entry, at);
    // The name is a folder of the night beside its own files.
    if (target.name && !/^[\w-]+$/.test(target.name)) {
      v.errors.push(`${at}.name: may hold only letters, digits, "-" and "_"`);
    }
    const fleet: FleetTargetConfig = {
      target,
      weight: entry.weight === undefined ? 1 : v.positive(entry.weight, `${at}.weight`),
      units: readUnits(v, entry.units, `${at}.units`),
      github: readGithub(v, entry.github, `${at}.github`),
    };
    if (entry.sonar !== undefined) {
      fleet.sonar = readSonar(v, { ...shared, ...v.object(entry.sonar, `${at}.sonar`) }, `${at}.sonar`);
    }
    return fleet;
  });

  const fold = (text: string) => path.posix.normalize(text.replaceAll("\\", "/")).replace(/\/$/, "").toLowerCase();
  targets.forEach(({ target }, i) => {
    for (const { target: other } of targets.slice(0, i)) {
      if (target.name.toLowerCase() === other.name.toLowerCase()) v.errors.push(`targets[${i}].name: duplicate target`);
      // Nor may one be another's worker worktree, or lie inside it.
      const [a, b] = [fold(target.dir), fold(other.dir)];
      const clashes = (x: string, y: string) => x === y || x.startsWith(`${y}/`) || x.replace(/-w\d+$/, "") === y;
      if (clashes(a, b) || clashes(b, a)) v.errors.push(`targets[${i}].dir: overlaps the folder of another target`);
    }
  });
  return targets;
}

function readPrices(v: Validator, value: unknown): Record<string, ModelPrice> {
  const entries = Object.entries(v.object(value, "models.prices")).map(([model, entry]) => {
    const field = `models.prices["${model}"]`;
    const price = v.object(entry, field);
    return [
      model,
      {
        inputPerMillionUsd: v.positive(price.inputPerMillionUsd, `${field}.inputPerMillionUsd`),
        outputPerMillionUsd: v.positive(price.outputPerMillionUsd, `${field}.outputPerMillionUsd`),
      },
    ] as const;
  });
  return Object.fromEntries(entries);
}

function readTirion(v: Validator, value: unknown): TirionConfig {
  const t = v.object(value, "tirion");
  const result: TirionConfig = {};
  for (const key of ["providerProfile", "baseModel"] as const) {
    if (t[key] !== undefined) result[key] = v.string(t[key], `tirion.${key}`);
  }
  return result;
}

/** The config with only the named units. An unknown name is an error. */
export function selectUnits<T extends GraveyardConfig>(config: T, names: string[]): T {
  const valid = config.units.map((unit) => unit.name);
  const unknown = names.filter((name) => !valid.includes(name));
  if (unknown.length > 0) {
    const list = (items: string[]) => items.map((item) => safeText(item)).join(", ");
    throw new ConfigError(`Unknown unit: ${list(unknown)}. Valid names: ${list(valid)}`);
  }
  return { ...config, units: config.units.filter((unit) => names.includes(unit.name)) };
}

export function validateConfig(raw: unknown, source = "graveyard.config.json"): GraveyardConfig {
  if (!isObject(raw)) throw new ConfigError(`${source}: expected a JSON object`);
  const v = new Validator();
  const stryker = v.object(raw.stryker, "stryker");
  const models = v.object(raw.models, "models");
  const fleet = raw.targets === undefined ? undefined : readTargets(v, raw);
  const model = (name: "triage" | "writer" | "writerStrong" | "prober" | "reviewer"): ModelChoice => {
    const one = (value: unknown, field: string) => {
      if (value !== "tirion") return v.matching(value, field, /^[\w-]+:\S+$/, 'a "provider:model" string');
      if (name !== "triage") v.errors.push(`${field}: "tirion" is allowed only in models.triage`);
      return value;
    };
    const value = models[name];
    if (!Array.isArray(value)) return one(value, `models.${name}`);
    return v.array(value, `models.${name}`).map((entry, i) => one(entry, `models.${name}[${i}]`));
  };

  const config: GraveyardConfig = {
    target: fleet ? fleet[0]?.target! : readTarget(v, raw.target),
    stryker: {
      concurrency: v.positiveInteger(stryker.concurrency, "stryker.concurrency"),
      timeoutMs: v.positiveInteger(stryker.timeoutMs, "stryker.timeoutMs"),
      unitTimeoutMinutes: v.positive(stryker.unitTimeoutMinutes, "stryker.unitTimeoutMinutes"),
    },
    units: fleet ? (fleet[0]?.units ?? []) : readUnits(v, raw.units),
    writer: raw.writer === undefined ? "tirion" : v.oneOf(raw.writer, "writer", ["tirion", "omega"]),
    models: { triage: model("triage"), writer: model("writer") },
    budgetUsd: v.positive(raw.budgetUsd, "budgetUsd"),
    until: v.matching(raw.until, "until", /^([01]\d|2[0-3]):[0-5]\d$/, "a time as HH:MM"),
    github: fleet ? fleet[0]?.github! : readGithub(v, raw.github),
  };
  if (fleet) {
    config.targets = fleet;
    config.sonar = fleet[0]?.sonar;
  } else if (raw.sonar !== undefined) config.sonar = readSonar(v, raw.sonar);
  if (raw.tirion !== undefined) config.tirion = readTirion(v, raw.tirion);
  if (models.prices !== undefined) config.models.prices = readPrices(v, models.prices);
  if (raw.ladder !== undefined) {
    config.ladder = v.array(raw.ladder, "ladder").map((rung, i) => v.oneOf(rung, `ladder[${i}]`, RUNGS));
  }
  if (models.writerStrong !== undefined || config.ladder?.includes("omega:writerStrong")) {
    config.models.writerStrong = model("writerStrong");
  }
  if (models.prober !== undefined) config.models.prober = model("prober");
  if (models.reviewer !== undefined) config.models.reviewer = model("reviewer");
  if (raw.witness !== undefined) {
    const {
      rounds = WITNESS_DEFAULTS.rounds,
      timeoutMs = WITNESS_DEFAULTS.timeoutMs,
      minCases = WITNESS_DEFAULTS.minCases,
    } = v.object(raw.witness, "witness");
    config.witness = {
      minCases: v.positiveInteger(minCases, "witness.minCases"),
      rounds: v.positiveInteger(rounds, "witness.rounds"),
      timeoutMs: v.positiveInteger(timeoutMs, "witness.timeoutMs"),
    };
  }
  if (raw.workers !== undefined) config.workers = v.positiveInteger(raw.workers, "workers");
  if (raw.ledger !== undefined) {
    const { retryDeadAfterDays = 7 } = v.object(raw.ledger, "ledger");
    config.ledger = { retryDeadAfterDays: v.positive(retryDeadAfterDays, "ledger.retryDeadAfterDays") };
  }

  if (raw.disk !== undefined) {
    const { minFreeMb = DISK_DEFAULTS.minFreeMb, stopFreeMb = DISK_DEFAULTS.stopFreeMb } = v.object(raw.disk, "disk");
    config.disk = {
      minFreeMb: v.positiveInteger(minFreeMb, "disk.minFreeMb"),
      stopFreeMb: v.positiveInteger(stopFreeMb, "disk.stopFreeMb"),
    };
    const { minFreeMb: min, stopFreeMb: stop } = config.disk;
    if (min && stop >= min) v.errors.push("disk.stopFreeMb: must be below disk.minFreeMb");
  }

  if (raw.awake !== undefined) {
    if (typeof raw.awake !== "boolean") v.fail("awake", "true or false", raw.awake);
    config.awake = raw.awake !== false;
  }

  if (raw.tracing !== undefined) {
    const { captureContent = false } = v.object(raw.tracing, "tracing");
    if (typeof captureContent !== "boolean") v.fail("tracing.captureContent", "true or false", captureContent);
    config.tracing = { captureContent: captureContent === true };
  }

  if (v.errors.length > 0) {
    // Field names can come from the file itself, so each problem is held to its line.
    throw new ConfigError(`Invalid ${source}:\n  ${v.errors.map((e) => safeText(e)).join("\n  ")}`);
  }
  return config;
}

/** Returns undefined when the file does not exist. */
function readOptional(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * The real path of a command-line path, which must stay inside the repository both as written
 * and after symlinks are followed. Undefined when nothing is there.
 */
export function pathInside(rootDir: string, value: string, option: string): string | undefined {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(root, value);
  const refuse = (why: string) => new ConfigError(`${option}: ${safeText(value)} ${why}`);
  const relative = path.relative(root, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw refuse("resolves outside the repository");
  }
  if (!lstatSync(resolved, { throwIfNoEntry: false })) return undefined;
  if (!existsSync(resolved)) throw refuse("is a broken link");
  // The native form also settles letter case and short names on Windows.
  const real = realpathSync.native(resolved);
  const realRoot = realpathSync.native(root);
  if (real !== realRoot && !real.startsWith(path.join(realRoot, path.sep))) {
    throw refuse("resolves outside the repository");
  }
  return real;
}

/** The file --config names: an existing .json file inside the repository. */
function namedConfig(rootDir: string, value: string): string {
  const isJson = (file: string) => file.toLowerCase().endsWith(".json");
  if (!isJson(value)) throw new ConfigError(`--config: ${safeText(value)} is not a .json file`);
  const file = pathInside(rootDir, value, "--config");
  if (file === undefined) throw new ConfigError(`Config file not found: ${safeText(path.resolve(rootDir, value))}`);
  if (!isJson(file) || !statSync(file).isFile()) {
    throw new ConfigError(`--config: ${safeText(value)} is not a .json file`);
  }
  return file;
}

/** Paths inside the config resolve from rootDir, wherever the config file itself is. */
export function loadConfig(options: { rootDir?: string; env?: Env; configPath?: string } = {}): LoadedConfig {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const file =
    options.configPath === undefined
      ? path.join(rootDir, "graveyard.config.json")
      : namedConfig(rootDir, options.configPath);
  const text = readOptional(file);
  if (text === undefined) throw new ConfigError(`Config file not found: ${safeText(file)}`);

  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    // The parser quotes the file, line breaks and all.
    throw new ConfigError(`${safeText(file)} is not valid JSON: ${safeText((error as Error).message)}`);
  }

  const dotEnv = parseEnv(readOptional(path.join(rootDir, ".env")) ?? "");
  const source = options.configPath === undefined ? undefined : safeText(file);
  return { ...validateConfig(raw, source), rootDir, env: { ...dotEnv, ...(options.env ?? process.env) } };
}
