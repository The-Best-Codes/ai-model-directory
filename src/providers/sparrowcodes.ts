import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  type: z.string(),
  available: z.boolean(),
  test: z.boolean().nullish(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  supports_tools: z.boolean().nullish(),
  pricing_usd: z
    .object({
      currency: z.literal("USD"),
      input: z.number().nullish(),
      output: z.number().nullish(),
      cache_read: z.number().nullish(),
    })
    .nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const sparrowcodesProvider: ProviderDefinition = {
  name: "sparrowcodes",
  outputDirectory: "data/providers/sparrowcodes/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.sparrowcodes.com/v1/models", {
      schema: responseSchema,
      label: "SparrowCodes API error",
    });

    const models = response.data.filter(
      (model) => model.available && model.test !== true,
    );

    progress?.tick(`api.sparrowcodes.com/v1/models (${models.length})`, true);

    return models.map((model) =>
      compactObject({
        id: model.id,
        name: model.name ?? model.id,
        features: compactObject({
          attachment: hasAttachmentSource(model.input_modalities) ?? false,
          tool_call: model.supports_tools ?? undefined,
        }),
        pricing: model.pricing_usd
          ? compactObject({
              input: nonNegativeNumber(model.pricing_usd.input),
              output: nonNegativeNumber(model.pricing_usd.output),
              cache_read: nonNegativeNumber(model.pricing_usd.cache_read),
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: model.type === "chat" ? ["text" as const] : undefined,
        }),
      }),
    );
  },
};
