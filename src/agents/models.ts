// Model providers and spend limits shared by the crew's Omega agents.
import {
  createProviderFromModel,
  priceTokensUsd,
  ProviderRegistry,
  type ModelProvider,
  type OmegaSpendBudgetPolicy,
} from "@future-agi/omega-core";
import type { Env, ModelPrice } from "../config.ts";
import { isOutage, OutageError } from "./outage.ts";
import type { ModelQuota } from "./quota.ts";

/** The token ceiling of one agent run when its model has no price. */
const MAX_RUN_TOKENS = 500_000;

export function createModel(spec: string, env: Env): ModelProvider {
  return createProviderFromModel(spec, { env });
}

/**
 * The limit for one agent run. A priced model is held to the USD left in the night's budget.
 * Omega refuses a USD limit on a paid model it cannot price, so those get a token limit.
 */
export function spendPolicy(
  model: ModelProvider,
  price: ModelPrice | undefined,
  remainingUsd: number,
): OmegaSpendBudgetPolicy {
  // Only a provider that can bound a call beforehand can be blocked; others, such as test doubles, warn.
  const mode = model.hardBudget && model.honorsMaxOutputTokens ? "block" : "warn";
  if (!price) return { maxRunTokens: MAX_RUN_TOKENS, mode };
  return { maxRunUsd: Math.max(remainingUsd, 0.01), priceTable: { [model.id]: price }, mode };
}

/** The model with another generate(). */
function withGenerate(model: ModelProvider, generate: ModelProvider["generate"]): ModelProvider {
  // Omega's symbol properties give access to the provider underneath, which would bypass this.
  return new Proxy(model, {
    get: (target, key) => {
      if (typeof key === "symbol") return undefined;
      return key === "generate" ? generate : Reflect.get(target, key, target);
    },
    has: (target, key) => typeof key !== "symbol" && Reflect.has(target, key),
  });
}

/** Reports what each call cost, so that spend counts even when the run fails later. */
export function metered(model: ModelProvider, price: ModelPrice | undefined, spend: (usd: number) => void): ModelProvider {
  return withGenerate(model, async (request) => {
    const response = await model.generate(request);
    const { inputTokens = 0, outputTokens = 0, costUsd } = response.usage ?? {};
    const usd = costUsd ?? (price && priceTokensUsd(inputTokens, outputTokens, model.id, { [model.id]: price }));
    if (usd) spend(usd);
    return response;
  });
}

/** Why a role's call failed: no model of it is free, its provider is down, or anything else. */
export type Refusal = "limited" | OutageError | undefined;

/**
 * A role's models as one: each call goes to the first that is free, and moves on when that one is
 * rate-limited. Omega's workflow turns errors into text, so why a call failed is reported to
 * `failed` while the error is still typed.
 */
export function fallbackModel(
  models: { name: string; model: ModelProvider }[],
  quota: ModelQuota,
  role: string,
  failed: (why: Refusal) => void,
): ModelProvider {
  const names = models.map((entry) => entry.name);
  const primary = (models.find((entry) => quota.isFree(entry.name)) ?? models[0]!).model;
  return withGenerate(primary, async (request) => {
    const tried = new Set<string>();
    let refusal: unknown;
    for (;;) {
      const next = models.find((entry) => !tried.has(entry.name) && quota.isFree(entry.name));
      if (!next) {
        failed("limited");
        throw refusal ?? new Error(`no model is free for ${role}`);
      }
      tried.add(next.name);
      quota.called(next.name);
      try {
        // Each provider sends its own model name, whichever the request was built for.
        return await next.model.generate(request);
      } catch (error) {
        if (!quota.refused(next.name, error, role, names)) {
          failed(isOutage(error) ? new OutageError(next.name) : undefined);
          throw error;
        }
        refusal = error;
      }
    }
  });
}

export function registryOf(model: ModelProvider): ProviderRegistry {
  const providers = new ProviderRegistry();
  providers.register(model);
  return providers;
}
