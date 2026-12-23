// The engine a target picks with `target.engine`. SPEC.md section 24.
import type { TargetConfig } from "../config.ts";
import type { MutationEngine } from "./engine.ts";
import { mutmutEngine } from "./mutmut.ts";
import { strykerEngine } from "./stryker.ts";

export const engineFor = (target: TargetConfig): MutationEngine =>
  target.engine === "mutmut" ? mutmutEngine : strykerEngine;
