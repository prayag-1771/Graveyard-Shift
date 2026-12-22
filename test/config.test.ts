import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ConfigError, loadConfig, parseEnv, secretValues, validateConfig } from "../src/config.ts";

const repoRoot = path.join(import.meta.dirname, "..");
const realConfig = readFileSync(path.join(repoRoot, "graveyard.config.json"), "utf8");
const sample = () => JSON.parse(realConfig);

/** A temporary project directory. The repo's own .env is never read by tests. */
function project(t: TestContext, config: string, dotEnv?: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "graveyard-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "graveyard.config.json"), config);
  if (dotEnv !== undefined) writeFileSync(path.join(dir, ".env"), dotEnv);
  return dir;
}

test("the repository's config is valid", (t) => {
  const config = loadConfig({ rootDir: project(t, realConfig), env: {} });
  assert.equal(config.target.name, "dayjs");
  assert.equal(config.writer, "tirion");
  assert.equal(config.target.verifyEnv.length, 3);
  assert.equal(config.sonar?.cloud, "eu");
});

test("writer, sonar and the complexity threshold are optional", () => {
  const raw = sample();
  delete raw.writer;
  delete raw.sonar.complexityThreshold;
  assert.equal(validateConfig(raw).writer, "tirion");
  assert.equal(validateConfig(raw).sonar?.complexityThreshold, 25);
  delete raw.sonar;
  assert.equal(validateConfig(raw).sonar, undefined);
});

test("the tirion model choice is optional, and its values must be non-empty strings", () => {
  const raw = sample();
  assert.deepEqual(validateConfig(raw).tirion, { providerProfile: "claude_code", baseModel: "claude-sonnet-5-6" });
  raw.tirion = { baseModel: "m" };
  assert.deepEqual(validateConfig(raw).tirion, { baseModel: "m" });
  delete raw.tirion;
  assert.equal(validateConfig(raw).tirion, undefined);
  for (const value of ["", " ", 5, null]) {
    raw.tirion = { providerProfile: value, baseModel: value };
    assert.throws(() => validateConfig(raw), /tirion\.providerProfile: [\s\S]*tirion\.baseModel: /);
  }
  raw.tirion = "claude";
  assert.throws(() => validateConfig(raw), /tirion: expected an object/);
});

test("missing fields are all named", () => {
  const raw = sample();
  delete raw.target.baseBranch;
  delete raw.budgetUsd;
  assert.throws(() => validateConfig(raw), (error: Error) => {
    assert.ok(error instanceof ConfigError);
    assert.match(error.message, /target\.baseBranch: missing/);
    assert.match(error.message, /budgetUsd: missing/);
    return true;
  });
});

test("invalid values are rejected", () => {
  const cases: [(raw: any) => void, RegExp][] = [
    [(raw) => (raw.until = "25:00"), /until: expected a time/],
    [(raw) => (raw.writer = "gpt"), /writer: expected "tirion" or "omega"/],
    [(raw) => (raw.stryker.concurrency = 1.5), /stryker\.concurrency/],
    [(raw) => (raw.units = []), /units: expected a non-empty array/],
    [(raw) => (raw.units[1].source = raw.units[0].source), /units\[1\]\.source: duplicate/],
    [(raw) => (raw.units[0].tests = ["../outside.test.js"]), /units\[0\]\.tests\[0\]: must be a relative path/],
    [(raw) => (raw.target.testCommand = "npx jest"), /target\.testCommand/],
    [(raw) => (raw.target.verifyEnv = [{ TZ: 1 }]), /target\.verifyEnv\[0\]\.TZ/],
    [(raw) => (raw.models.triage = "gemini"), /models\.triage/],
    [(raw) => (raw.sonar.cloud = "asia"), /sonar\.cloud/],
  ];
  for (const [change, expected] of cases) {
    const raw = sample();
    change(raw);
    assert.throws(() => validateConfig(raw), expected);
  }
  assert.throws(() => validateConfig([]), /expected a JSON object/);
});

test("a missing or broken config file gives a clear error", (t) => {
  assert.throws(() => loadConfig({ rootDir: project(t, "{") }), /is not valid JSON/);
  assert.throws(() => loadConfig({ rootDir: path.join(tmpdir(), "no-such-graveyard") }), /Config file not found/);
});

test(".env parsing handles comments, quotes, equals signs and CRLF", () => {
  const parsed = parseEnv('# comment\r\n\r\nA=1\r\n B = two words \r\nC="quoted # kept"\nD=x=y\nE=\n');
  assert.deepEqual(parsed, { A: "1", B: "two words", C: "quoted # kept", D: "x=y", E: "" });
  assert.deepEqual(parseEnv(""), {});
});

test("a bad .env line is reported by number without its content", () => {
  assert.throws(() => parseEnv("A=1\nsecretwithoutequals"), (error: Error) => {
    assert.match(error.message, /line 2/);
    assert.doesNotMatch(error.message, /secretwithoutequals/);
    return true;
  });
});

test("the environment overrides .env", (t) => {
  const rootDir = project(t, realConfig, "SONAR_TOKEN=from-file\nONLY_FILE=yes\n");
  const { env } = loadConfig({ rootDir, env: { SONAR_TOKEN: "from-env" } });
  assert.equal(env.SONAR_TOKEN, "from-env");
  assert.equal(env.ONLY_FILE, "yes");
});

test("a missing or empty .env is fine", (t) => {
  for (const dotEnv of [undefined, ""]) {
    const { env } = loadConfig({ rootDir: project(t, realConfig, dotEnv), env: { A: "1" } });
    assert.deepEqual(env, { A: "1" });
  }
});

test("secretValues picks secret-looking variables only", () => {
  const env = { SONAR_TOKEN: "abcdef123", FI_API_KEY: "key-value", PATH: "/usr/bin", FI_SECRET_KEY: "" };
  assert.deepEqual(secretValues(env), ["abcdef123", "key-value"]);
});
