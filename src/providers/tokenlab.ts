import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.string().nullish();

const tokenPricingSchema = z.object({
  input_per_1m: priceSchema,
  output_per_1m: priceSchema,
  currency: z.string().nullish(),
});

const cachePricingSchema = z.object({
  cache_read_per_1m: priceSchema,
  cache_write_per_1m: priceSchema,
});

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number().nullish(),
  tokenlab: z.object({
    pricing: tokenPricingSchema,
    official_pricing: tokenPricingSchema,
    cache_pricing: cachePricingSchema.nullish(),
    official_cache_pricing: cachePricingSchema.nullish(),
    capabilities: z.array(z.string()),
    max_input_tokens: z.number().nullish(),
    max_output_tokens: z.number().nullish(),
    category: z.string(),
    pricing_unit: z.string(),
    lifecycle: z.object({ released_at: z.string().nullish() }).nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;

function price(value: string | null | undefined) {
  return value === null || value === undefined
    ? undefined
    : nonNegativeNumber(Number(value));
}

function tokenPricing(model: ApiModel) {
  const details = model.tokenlab;

  if (details.pricing_unit !== "per_token") {
    return undefined;
  }

  const platform =
    details.pricing.input_per_1m !== null &&
    details.pricing.input_per_1m !== undefined;
  const pricing = platform ? details.pricing : details.official_pricing;
  const cache = platform
    ? details.cache_pricing
    : details.official_cache_pricing;

  if (pricing.currency && pricing.currency !== "USD") {
    return undefined;
  }

  return compactObject({
    input: price(pricing.input_per_1m),
    output: price(pricing.output_per_1m),
    cache_read: price(cache?.cache_read_per_1m),
    cache_write: price(cache?.cache_write_per_1m),
  });
}

function modalitiesFor(model: ApiModel) {
  const capabilities = model.tokenlab.capabilities;

  switch (model.tokenlab.category) {
    case "chat":
      return {
        input: [
          "text",
          ...(hasAnyString(capabilities, "vision") ? (["image"] as const) : []),
        ] as ModelModality[],
        output: ["text" as const],
      };
    case "embedding":
      return { input: ["text" as const] };
    case "image":
      return {
        input: [
          "text",
          ...(hasAnyString(capabilities, "image-edit", "image-to-image")
            ? (["image"] as const)
            : []),
        ] as ModelModality[],
        output: ["image" as const],
      };
    case "video":
      return { input: ["text" as const], output: ["video" as const] };
    case "tts":
      return { input: ["text" as const], output: ["audio" as const] };
    case "stt":
      return { input: ["audio" as const], output: ["text" as const] };
    default:
      return undefined;
  }
}

export const tokenlabProvider: ProviderDefinition = {
  name: "tokenlab",
  outputDirectory: "data/providers/tokenlab/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.tokenlab.sh/v1/models", {
      schema: responseSchema,
      label: "TokenLab API error",
    });

    progress?.tick(`api.tokenlab.sh/v1/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const details = model.tokenlab;
      const capabilities = details.capabilities;
      const modalities = modalitiesFor(model);

      return compactObject({
        id: model.id,
        name: model.id,
        release_date:
          timestampFromDateInput(details.lifecycle?.released_at) ??
          timestampFromUnixSeconds(model.created),
        features:
          details.category === "chat"
            ? {
                attachment: hasAnyString(capabilities, "vision"),
                reasoning: hasAnyString(capabilities, "reasoning"),
                tool_call: hasAnyString(capabilities, "tool-use"),
                structured_output: hasAnyString(capabilities, "json-mode"),
              }
            : undefined,
        pricing: tokenPricing(model),
        limit: compactObject({
          context: integerGreaterThanZero(details.max_input_tokens),
          output: integerGreaterThanZero(details.max_output_tokens),
        }),
        modalities,
      });
    });
  },
};
