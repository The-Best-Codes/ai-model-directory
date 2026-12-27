import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  convertCurrencyAmount,
  fetchCurrencyExchangeRate,
} from "../lib/pricing.ts";
import type { ProviderDefinition } from "./types.ts";

const responseSchema = z.object({
  data: z.array(z.looseObject({ type: z.string() })),
});

const modelSchema = z.object({
  id: z.string().min(1),
  contextWindowTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive().nullish(),
  pricing: z.object({
    promptToken: z.number().nonnegative(),
    cachedPromptToken: z.number().nonnegative().optional(),
    completionToken: z.number().nonnegative(),
  }),
});

const retiredOrRedirectedIds = new Set([
  "deepseek-v4.1-flash",
  "deepseek-v4-flash-0731",
  "glm-5.2",
  "kimi-k2.6",
  "kimi-k2.7-code",
  "kimi-k3",
  "minimax-m2.5",
]);

export const greenptProvider: ProviderDefinition = {
  name: "greenpt",
  outputDirectory: "data/providers/greenpt/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);
    const { data } = await fetchJson("https://api.greenpt.ai/v1/pricing", {
      schema: responseSchema,
      label: "GreenPT EU pricing API error",
    });
    const models = data
      .filter((entry) => entry.type === "LLM")
      .map((entry) => modelSchema.parse(entry))
      .filter(
        ({ id }) =>
          !retiredOrRedirectedIds.has(id) && !id.startsWith("glm-5.2-"),
      );
    progress?.tick(`api.greenpt.ai/v1/pricing (${models.length})`, true);

    const eurToUsd = await fetchCurrencyExchangeRate("eur", "usd");
    progress?.tick(`eur->usd (${eurToUsd.toString()})`, true);

    return models.map(
      ({ id, pricing, contextWindowTokens, maxOutputTokens }) => ({
        id,
        name: id,
        pricing: compactObject({
          input: convertCurrencyAmount(pricing.promptToken, eurToUsd),
          output: convertCurrencyAmount(pricing.completionToken, eurToUsd),
          cache_read: convertCurrencyAmount(
            pricing.cachedPromptToken,
            eurToUsd,
          ),
        }),
        limit: compactObject({
          context: contextWindowTokens,
          output: maxOutputTokens ?? undefined,
        }),
      }),
    );
  },
};
