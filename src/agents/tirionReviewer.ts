// Tirion, in ask mode, reviews a test an Omega writer wrote, SonarQube checks included. SPEC.md section 18.
import type { Env, TirionConfig } from "../config.ts";
import { REVIEW_INSTRUCTIONS } from "./reviewer.ts";
import { tirionAsk, type TirionRun, type TirionRunOptions } from "./tirionWriter.ts";

export function tirionReviewer(
  request: { question: string; graveyardFile: string; targetDir: string },
  config: { env: Env; tirion?: TirionConfig },
  options: TirionRunOptions = {},
): Promise<TirionRun> {
  const task = [
    REVIEW_INSTRUCTIONS,
    `Also run your SonarQube checks on ${request.graveyardFile}. List each new issue they report in that file ` +
      `as a string in "sonarIssues", and answer "revise" when there is one. Change no files.`,
    request.question,
  ].join("\n\n");
  return tirionAsk({ task, targetDir: request.targetDir }, config, options);
}
