// Stands in for mutmut 3. It notes each call, with the settings it was given, in calls.jsonl
// beside itself. A mutant is killed once a graveyard file is among the selected tests.
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
const settings = fs.readFileSync("setup.cfg", "utf8");
fs.appendFileSync(path.join(__dirname, "calls.jsonl"), `${JSON.stringify({ args, settings, cwd: process.cwd() })}\n`);

const status = settings.includes("graveyard") ? "killed" : "survived";
const diffs = {
  "calc.core.x_add__mutmut_1": [" def add(a, b):", "-    return a + b", "+    return a - b"],
  "calc.core.x\u01c1Till\u01c1take__mutmut_1": [
    " def take(self, amount):",
    "-    if amount > self.cash:",
    "+    if amount >= self.cash:",
    '         raise ValueError("not enough")',
  ],
};
if (args[0] === "results") {
  for (const name of Object.keys(diffs)) console.log(`    ${name}: ${status}`);
  console.log("    calc.core.x_subtract__mutmut_1: killed");
}
if (args[0] === "show") {
  console.log([`# ${args[1]}: ${status}`, "--- calc/core.py", "+++ calc/core.py", "@@ -1,3 +1,3 @@", ...diffs[args[1]]].join("\n"));
}
