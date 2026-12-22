// Model providers and spend limits shared by the crew's Omega agents.
import {
  createProviderFromModel,
  priceTokensUsd,
  ProviderRegistry,
  type ModelProvider,
  type OmegaSpendBudgetPolicy,
} from "@future-agi/omega-core";
import type { Env, ModelPrice } from "../config.ts";
import { RateLimitError, rateLimitDelayMs } from "./rateLimit.ts";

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

/**
 * Reports what each call cost, so that spend counts even when the run fails later. Omega's
 * workflow turns errors into text, so a rate limit is also reported here, while it is still typed;
 * a later call that succeeds reports undefined.
 */
export function metered(
  model: ModelProvider,
  price: ModelPrice | undefined,
  spend: (usd: number) => void,
  rateLimited: (error: RateLimitError | undefined) => void = () => {},
): ModelProvider {
  const generate: ModelProvider["generate"] = async (request) => {
    let response;
    try {
      response = await model.generate(request);
    } catch (error) {
      const delay = rateLimitDelayMs(error);
      if (delay !== undefined) rateLimited(new RateLimitError(model.id, delay));
      throw error;
    }
    rateLimited(undefined);
    const { inputTokens = 0, outputTokens = 0, costUsd } = response.usage ?? {};
    const usd = costUsd ?? (price && priceTokensUsd(inputTokens, outputTokens, model.id, { [model.id]: price }));
    if (usd) spend(usd);
    return response;
  };
  // Omega's symbol properties give access to the provider underneath, which would bypass the meter.
  return new Proxy(model, {
    get: (target, key) => {
      if (typeof key === "symbol") return undefined;
      return key === "generate" ? generate : Reflect.get(target, key, target);
    },
    has: (target, key) => typeof key !== "symbol" && Reflect.has(target, key),
  });
}

export function registryOf(model: ModelProvider): ProviderRegistry {
  const providers = new ProviderRegistry();
  providers.register(model);
  return providers;
}
