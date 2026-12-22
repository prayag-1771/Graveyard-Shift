// The Omega reviewer of a verified graveyard test. SPEC.md section 18.
import { agent, type OmegaAgent } from "@future-agi/omega-core";
import { unfence } from "./triage.ts";

export interface Review {
  verdict: "approve" | "revise";
  notes: string;
  sonarIssues: unknown[];
}

export const REVIEW_INSTRUCTIONS = `You review one test written to catch a mutant: a small bug planted in the code.
The message holds the graveyard test file, the name of the new test, the mutant, the witness (an input that
tells the two apart, if one was found) and the start of the existing test file.
The test is already verified: it passes on the original code and fails on the mutant.

Answer "revise" only when one of these is not met:
- the assertion is about behaviour, not about implementation details;
- the test name says what bug it catches;
- it matches the existing test file's style.

Reply with one JSON object and nothing else:
{"verdict": "approve" | "revise", "notes": "<what to change, or empty>", "sonarIssues": []}`;

export function reviewerAgent(model: string): OmegaAgent {
  return agent({ id: "reviewer", name: "Reviewer", instructions: REVIEW_INSTRUCTIONS, model, tools: [] });
}

/** Undefined when the reply is not the object asked for. */
export function parseReview(text: string): Review | undefined {
  try {
    const { verdict, notes = "", sonarIssues = [] } = JSON.parse(unfence(text)) as Record<string, unknown>;
    if ((verdict === "approve" || verdict === "revise") && typeof notes === "string" && Array.isArray(sonarIssues)) {
      return { verdict, notes, sonarIssues };
    }
  } catch {
    // Not JSON, or not an object.
  }
  return undefined;
}
