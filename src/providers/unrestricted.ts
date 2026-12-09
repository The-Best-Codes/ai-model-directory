import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  display_name: z.string().nullish(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  pricing: z.object({
    input: z.number().nullish(),
    cached_input: z.number().nullish(),
    output: z.number().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const unrestrictedProvider: ProviderDefinition = {
  name: "unrestricted",
  outputDirectory: "data/providers/unrestricted/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.unrestricted.sh/v1/models", {
      schema: responseSchema,
      label: "Unrestricted API error",
    });

    progress?.tick(
      `api.unrestricted.sh/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.display_name ?? model.name ?? model.id,
        features: {
          attachment: hasAttachmentSource(model.input_modalities) ?? false,
        },
        pricing: compactObject({
          input: nonNegativeNumber(model.pricing.input),
          output: nonNegativeNumber(model.pricing.output),
          cache_read: nonNegativeNumber(model.pricing.cached_input),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: ["text" as const],
        }),
      }),
    );
  },
};
