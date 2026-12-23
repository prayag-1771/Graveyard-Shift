// The prober: writes cases that might tell the mutant from the original. SPEC.md section 17.
import { agent, type OmegaAgent } from "@future-agi/omega-core";
import type { ProbeCase } from "../tools/probe.ts";
import { unfence } from "./triage.ts";

const MAX_CASES = 30;
const RESULT_CHARS = 200;

const INSTRUCTIONS = `You look for an input on which a mutant (a small bug planted in the code) behaves differently
from the original. The message holds the source around it, the original text and the mutated text.

Write up to ${MAX_CASES} probe cases. Each is one JavaScript expression that calls the unit's public API and
returns a value to compare, for example dayjs.duration(-1, 'days').humanize(true). Use no await.
Give the imports the cases need, written exactly as they would be in the existing test file.
When earlier rounds are listed, their cases found no difference or failed: try other inputs.

Reply with one JSON object and nothing else:
{"imports": ["<import or require line>"], "cases": [{"name": "<short>", "code": "<expression>"}]}`;

const PYTHON_INSTRUCTIONS = INSTRUCTIONS.replace("one JavaScript expression", "one Python expression")
  .replace("dayjs.duration(-1, 'days').humanize(true). Use no await.", "calc.add(-1, 2). Use no await.")
  .replace("<import or require line>", "<import line>");

export function proberAgent(model: string, python = false): OmegaAgent {
  const instructions = python ? PYTHON_INSTRUCTIONS : INSTRUCTIONS;
  return agent({ id: "prober", name: "Prober", instructions, model, tools: [] });
}

/** A round that found no witness: its cases, with their results on the original or why it failed. */
export interface ProbeRound {
  cases: ProbeCase[];
  results?: unknown[];
  error?: string;
}

export function proberQuestion(context: object, rounds: ProbeRound[]): string {
  const earlier = rounds.map(({ cases, results, error }) => ({
    cases: cases.map(({ code }, i) => ({
      code,
      ...(results && { result: JSON.stringify(results[i]).slice(0, RESULT_CHARS) }),
    })),
    ...(error !== undefined && { error }),
  }));
  return JSON.stringify({ ...context, ...(earlier.length > 0 && { earlierRounds: earlier }) });
}

export function parseProbes(text: string): { imports: string[]; cases: ProbeCase[] } {
  const invalid = new Error("the reply was not the JSON object asked for");
  let reply: { imports?: unknown; cases?: unknown };
  try {
    reply = JSON.parse(unfence(text)) ?? {};
  } catch {
    throw invalid;
  }
  const imports = [reply.imports ?? []].flat();
  const cases = Array.isArray(reply.cases) ? reply.cases.slice(0, MAX_CASES) : [];
  const valid = (c: ProbeCase) => typeof c?.name === "string" && typeof c.code === "string" && c.code.trim() !== "";
  if (cases.length === 0 || !cases.every(valid) || !imports.every((line) => typeof line === "string")) throw invalid;
  return { imports: imports as string[], cases };
}
