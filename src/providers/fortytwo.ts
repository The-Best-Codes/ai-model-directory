import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import { filterModalities, hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const pricesSchema = z.object({
  input_usd_per_million: z.string().nullish(),
  cached_input_usd_per_million: z.string().nullish(),
  output_usd_per_million: z.string().nullish(),
});

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
  standard_prices: pricesSchema,
  context_token_limit: z.number().nullish(),
  output_token_limit: z.number().nullish(),
  knowledge_cutoff: z.string().nullish(),
  capabilities: z.object({
    reasoning: z.boolean().nullish(),
    input_modalities: z.array(z.string()).nullish(),
    output_modalities: z.array(z.string()).nullish(),
    function_calling: z.boolean().nullish(),
    structured_outputs: z.boolean().nullish(),
    parameters: z.array(z.string()).nullish(),
  }),
});

const responseSchema = z.object({ models: z.array(apiModelSchema) });

function price(value: string | null | undefined) {
  return value ? nonNegativeNumber(Number(value)) : undefined;
}

export const fortytwoProvider: ProviderDefinition = {
  name: "fortytwo",
  outputDirectory: "data/providers/fortytwo/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://platform.fortytwo.network/api/v1/public/catalog/models",
      { schema: responseSchema, label: "Fortytwo catalog API error" },
    );

    progress?.tick(
      `platform.fortytwo.network/api/v1/public/catalog/models (${response.models.length})`,
      true,
    );

    return response.models.map((model) => {
      const capabilities = model.capabilities;
      const input = filterModalities(capabilities.input_modalities);

      return compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
        knowledge_cutoff: timestampFromDateInput(model.knowledge_cutoff),
        features: {
          attachment: (input?.length ?? 0) > 1,
          reasoning: capabilities.reasoning ?? false,
          tool_call: capabilities.function_calling ?? false,
          structured_output: capabilities.structured_outputs ?? false,
          temperature: hasAnyString(capabilities.parameters, "temperature"),
        },
        pricing: compactObject({
          input: price(model.standard_prices.input_usd_per_million),
          output: price(model.standard_prices.output_usd_per_million),
          cache_read: price(model.standard_prices.cached_input_usd_per_million),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_token_limit),
          output: integerGreaterThanZero(model.output_token_limit),
        }),
        modalities: compactObject({
          input,
          output: filterModalities(capabilities.output_modalities),
        }),
      });
    });
  },
};
