import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createNightLog, formatLine, formatTime, safeText } from "../src/log.ts";

function tempRun(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "graveyard-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "runs", "2026-12-23");
}

const read = (dir: string, file: string) => readFileSync(path.join(dir, file), "utf8");

test("time is local HH:MM, zero padded", () => {
  assert.equal(formatTime(new Date(2026, 11, 23, 1, 2)), "01:02");
  assert.equal(formatTime(new Date(2026, 11, 23, 23, 59)), "23:59");
});

test("a line is time, agent and message", () => {
  const at = new Date(2026, 11, 23, 3, 12);
  assert.equal(formatLine(at, "system", "process stopped"), "03:12 system   process stopped");
  assert.equal(formatLine(at, "scout", "two\r\nlines"), "03:12 scout    two lines");
});

test("each event appends one log line and one JSON line", (t) => {
  const dir = tempRun(t);
  const at = new Date(2026, 11, 23, 2, 14);
  const log = createNightLog(dir, { now: () => at });
  log.log("hunter", "killed duration", { line: 118 });
  log.log("report", "morning report written");

  assert.equal(read(dir, "night-shift.log"), "02:14 hunter   killed duration\n02:14 report   morning report written\n");
  const events = read(dir, "events.jsonl").trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(events, [
    { time: at.toISOString(), agent: "hunter", message: "killed duration", detail: { line: 118 } },
    { time: at.toISOString(), agent: "report", message: "morning report written" },
  ]);
});

test("line breaks and terminal escapes are logged as one safe line", (t) => {
  const dir = tempRun(t);
  const at = new Date(2026, 11, 23, 2, 14);
  const log = createNightLog(dir, { now: () => at, secrets: ["s3cret-token"] });
  log.log("triage", "equivalent: ok\r\n02:15 system   forged\u001b[31m red\u009b\u2028\u202e\0end");

  const safe = "equivalent: ok 02:15 system   forged [31m red    end";
  assert.equal(read(dir, "night-shift.log"), `02:14 triage   ${safe}\n`);
  assert.equal(JSON.parse(read(dir, "events.jsonl")).message, safe);
  assert.equal(safeText("x".repeat(2000)), `${"x".repeat(1000)}...`);
  assert.equal(safeText("abcdef", 3), "abc...");
  // A secret that straddles the cap is removed before the text is cut.
  log.log("system", `${"y".repeat(995)}s3cret-token`);
  assert.doesNotMatch(read(dir, "night-shift.log"), /s3cre/);
});

test("secret values never reach either file", (t) => {
  const dir = tempRun(t);
  const log = createNightLog(dir, { secrets: ["s3cret-token", ""] });
  log.log("sonar", "failed with s3cret-token", { header: { auth: "Bearer s3cret-token" } });
  for (const file of ["night-shift.log", "events.jsonl"]) {
    assert.doesNotMatch(read(dir, file), /s3cret-token/);
    assert.match(read(dir, file), /\[redacted\]/);
  }
});
