// Stands in for tirion: fake-tirion.cjs <mode> <tirion arguments...>, with the task on stdin.
const fs = require("node:fs");
const path = require("node:path");

const [mode, ...args] = process.argv.slice(2);
const target = args[args.indexOf("--cd") + 1];

let task = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (task += chunk));
process.stdin.on("end", () => {
  // Outside the target, so it does not count as something the writer touched.
  const review = task.includes('"sonarIssues"');
  const saw = review ? "tirion-review-saw.json" : "tirion-saw.json";
  fs.writeFileSync(path.join(target, "..", saw), JSON.stringify({ args, task, env: process.env, cwd: process.cwd() }));
  if (mode === "hang") return setInterval(() => {}, 1000);
  if (mode === "crash") {
    process.stderr.write("something broke\n");
    process.exit(1);
  }
  const result = (status, extra) =>
    JSON.stringify({ session_id: "sess-1", final_text: "done", outcome: { status }, usage: { turn: {} }, ...extra });
  if (mode === "limited") {
    process.stdout.write(result("failed", { error: 'HTTP 429 RESOURCE_EXHAUSTED {"retryDelay": "7s"}' }));
    process.exit(1);
  }
  if (mode === "allowance") {
    process.stderr.write("error: quota exhausted; resets in 3h 50m (2026-12-23 05:10)\n");
    process.stdout.write(result("failed"));
    process.exit(1);
  }
  if (review && mode === "prose") {
    process.stdout.write(result("completed", { final_text: "The test looks fine." }));
    return;
  }
  if (review) {
    const verdict = mode === "revise" || mode === "sonar" ? "revise" : "approve";
    const notes = verdict === "revise" ? "name the bug" : "";
    const sonarIssues = mode === "sonar" ? ["javascript:S1481 unused variable"] : [];
    process.stdout.write(result("completed", { final_text: JSON.stringify({ verdict, notes, sonarIssues }) }));
    return;
  }
  // Triage runs in ask mode and only answers.
  if (args[args.indexOf("--mode") + 1] === "ask" && (mode === "ok" || mode === "equivalent")) {
    const verdict = mode === "equivalent" ? "equivalent" : "killable";
    const final_text = JSON.stringify({ verdict, reason: `tirion says ${verdict}`, hint: "ask tirion" });
    const turn = { estimated_usd_micros: 250000, subscription_covered_usd_micros: 200000 };
    process.stdout.write(result("completed", { final_text, usage: { turn } }));
    return;
  }
  if (mode === "overloaded") {
    process.stdout.write(result("failed", { error: "503 UNAVAILABLE: This model is currently experiencing high demand" }));
    process.exit(1);
  }
  if (mode === "cut-off") {
    process.stdout.write(result("incomplete", { error: "Model stream stalled: no first byte within 60 s" }));
    process.exit(1);
  }
  if (mode === "offline" || mode === "lost") {
    process.stderr.write(mode === "offline" ? "error: fetch failed (ECONNREFUSED)\n" : "connection lost\n");
    process.exit(mode === "offline" ? 1 : 75);
  }
  const test = [
    'const assert = require("node:assert");',
    'const { add } = require("../src/math.js");',
    "const test = (name, run) => run();",
    "const expect = (actual) => ({ toBe: (expected) => assert.strictEqual(actual, expected) });",
    'test("graveyard: ArithmeticOperator at L1 add returns the sum", () => expect(add(2, 3)).toBe(5));',
    "",
  ].join("\n");
  fs.writeFileSync(path.join(target, "test", "math.graveyard.test.js"), test);
  const turn = { estimated_usd_micros: 250000, subscription_covered_usd_micros: 200000 };
  const cost = mode === "costly" ? { usage: { turn } } : {};
  process.stdout.write(result(mode === "incomplete" ? "incomplete" : "completed", cost));
  process.exitCode = mode === "incomplete" ? 1 : 0;
});
