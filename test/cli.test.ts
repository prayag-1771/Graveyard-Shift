import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { HELP, run } from "../src/cli.ts";

/** A directory without a config, so no command here can start a real night. */
const empty = path.join(import.meta.dirname, "fixtures");

async function call(...argv: string[]) {
  let out = "";
  let err = "";
  const code = await run(argv, { out: (text) => (out += text), err: (text) => (err += text) }, empty);
  return { code, out, err };
}

test("help is shown for no command, help and --help", async () => {
  for (const argv of [[], ["help"], ["--help"], ["-h"], ["night", "--help"]]) {
    assert.deepEqual(await call(...argv), { code: 0, out: HELP, err: "" });
  }
});

test("every spec command is routed", async () => {
  for (const argv of [["setup-fork"], ["plan"], ["report", "--night", "2026-12-23"]]) {
    const result = await call(...argv);
    assert.equal(result.code, 1);
    assert.equal(result.err, `${argv[0]}: not built yet`);
  }
});

test("night and status need a config", async () => {
  for (const argv of [["night", "--until", "07:30", "--budget-usd", "5"], ["status"]]) {
    const result = await call(...argv);
    assert.equal(result.code, 1);
    assert.match(result.err, /Config file not found/);
  }
});

test("usage errors exit 2", async () => {
  for (const argv of [
    ["dig"],
    ["toString"],
    ["plan", "--until", "07:30"],
    ["plan", "extra"],
    ["night", "--until", "7am"],
    ["night", "--budget-usd", "0"],
    ["report", "--night", "yesterday"],
  ]) {
    assert.equal((await call(...argv)).code, 2, argv.join(" "));
  }
});

test("node src/cli.ts runs as a program", () => {
  const cli = path.join(import.meta.dirname, "..", "src", "cli.ts");
  const result = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /setup-fork/);
});
