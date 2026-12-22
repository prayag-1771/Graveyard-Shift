// The triage agent: can any test tell this mutant from the original? See SPEC.md section 7.
import { agent, type OmegaAgent } from "@future-agi/omega-core";

export interface Triage {
  verdict: "killable" | "equivalent";
  reason: string;
  /** How a test could catch the mutant. */
  hint: string;
}

const INSTRUCTIONS = `You triage one mutant from mutation testing: a small bug planted in the code that no test caught.
The message holds the source around it, the original text and the mutated text.

Decide whether it is equivalent: the mutated code behaves the same as the original for every input.
If any input gives a different return value, thrown error or observable effect, it is killable.
When you are not sure, say killable.

Reply with one JSON object and nothing else:
{"verdict": "killable" | "equivalent", "reason": "<one sentence>", "hint": "<an input or behaviour that would tell them apart, or empty>"}`;

export function triageAgent(model: string): OmegaAgent {
  return agent({ id: "triage", name: "Triage", instructions: INSTRUCTIONS, model, tools: [] });
}

export function parseTriage(text: string): Triage {
  try {
    const fenced = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/.exec(text);
    const { verdict, reason, hint } = JSON.parse(fenced?.[1] ?? text) as Record<string, unknown>;
    if ((verdict === "killable" || verdict === "equivalent") && typeof reason === "string" && typeof hint === "string") {
      return { verdict, reason, hint };
    }
  } catch {
    // Not JSON, or not an object: the same answer as any other invalid output.
  }
  // Wrongly trying to kill a mutant costs an attempt; wrongly dismissing it hides a missing test.
  return { verdict: "killable", reason: "triage output invalid", hint: "" };
}
