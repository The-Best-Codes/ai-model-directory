import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { nonNegativeNumber } from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  input_modalities: z.array(z.string()).nullish(),
  pricing: z
    .object({
      currency: z.literal("USD"),
      input_per_mtok_usd: z.number().nullish(),
      output_per_mtok_usd: z.number().nullish(),
    })
    .nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const aipgProvider: ProviderDefinition = {
  name: "aipg",
  outputDirectory: "data/providers/aipg/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.aipowergrid.io/v1/models", {
      schema: responseSchema,
      label: "AI Power Grid API error",
    });

    progress?.tick(
      `api.aipowergrid.io/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.id,
        features: {
          attachment: hasAttachmentSource(model.input_modalities) ?? false,
        },
        pricing: model.pricing
          ? compactObject({
              input: nonNegativeNumber(model.pricing.input_per_mtok_usd),
              output: nonNegativeNumber(model.pricing.output_per_mtok_usd),
            })
          : undefined,
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: ["text" as const],
        }),
      }),
    );
  },
};
