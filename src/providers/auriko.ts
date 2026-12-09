import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import { filterModalities, hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const tierSchema = z.object({
  name: z.string(),
  input_price: z.number().nullish(),
  output_price: z.number().nullish(),
  cache_read_price: z.number().nullish(),
  cache_write_price: z.number().nullish(),
});

const providerSchema = z.object({
  provider: z.string(),
  context_window: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  capabilities: z.object({
    supports_structured_output: z.boolean().nullish(),
    supports_tools: z.boolean().nullish(),
    supports_vision: z.boolean().nullish(),
    supports_reasoning: z.boolean().nullish(),
  }),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  tiers: z.array(tierSchema),
  shutdown_at: z.string().nullish(),
});

const apiModelSchema = z.object({
  family: z.string(),
  author: z.string(),
  display_name: z.string().nullish(),
  providers: z.array(providerSchema),
  supported_parameters: z.array(z.string()).nullish(),
});

const responseSchema = z.object({
  models: z.record(z.string(), apiModelSchema),
});

type ApiModel = z.infer<typeof apiModelSchema>;

function primaryProvider(model: ApiModel) {
  return (
    model.providers.find((provider) => provider.provider === model.author) ??
    model.providers[0]
  );
}

export const aurikoProvider: ProviderDefinition = {
  name: "auriko",
  outputDirectory: "data/providers/auriko/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.auriko.ai/v1/directory/models",
      { schema: responseSchema, label: "Auriko directory API error" },
    );

    const models = Object.values(response.models);

    progress?.tick(
      `api.auriko.ai/v1/directory/models (${models.length})`,
      true,
    );

    return models.map((model) => {
      const provider = primaryProvider(model);
      const capabilities = provider?.capabilities;
      const tier =
        provider?.tiers.find((entry) => entry.name === "standard") ??
        provider?.tiers[0];

      return compactObject({
        id: model.family,
        name: model.display_name ?? model.family,
        features: capabilities
          ? {
              attachment: capabilities.supports_vision ?? false,
              reasoning: capabilities.supports_reasoning ?? false,
              tool_call: capabilities.supports_tools ?? false,
              structured_output:
                capabilities.supports_structured_output ?? false,
              temperature: hasAnyString(
                model.supported_parameters,
                "temperature",
              ),
            }
          : undefined,
        pricing: tier
          ? compactObject({
              input: nonNegativeNumber(tier.input_price),
              output: nonNegativeNumber(tier.output_price),
              cache_read: nonNegativeNumber(tier.cache_read_price),
              cache_write: nonNegativeNumber(tier.cache_write_price),
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(provider?.context_window),
          output: integerGreaterThanZero(provider?.max_output_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(provider?.input_modalities),
          output: filterModalities(provider?.output_modalities),
        }),
      });
    });
  },
};
