import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { nonNegativeNumber } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  input: z.number().nullish(),
  output: z.number().nullish(),
  cached_input: z.number().nullish(),
  vision: z.boolean().nullish(),
});

const responseSchema = z.object({
  currency: z.literal("USD"),
  unit: z.literal("per 1M tokens"),
  models: z.array(apiModelSchema),
});

export const cloudcodeProvider: ProviderDefinition = {
  name: "cloudcode",
  outputDirectory: "data/providers/cloudcode/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://cloudcode.one/models.json", {
      schema: responseSchema,
      label: "CloudCode.ONE API error",
    });

    progress?.tick(
      `cloudcode.one/models.json (${response.models.length})`,
      true,
    );

    return response.models.map((model) =>
      compactObject({
        id: model.id,
        name: model.id,
        features: { attachment: model.vision ?? false },
        pricing: compactObject({
          input: nonNegativeNumber(model.input),
          output: nonNegativeNumber(model.output),
          cache_read: nonNegativeNumber(model.cached_input),
        }),
        modalities: {
          input: model.vision
            ? ["text" as const, "image" as const]
            : ["text" as const],
          output: ["text" as const],
        },
      }),
    );
  },
};
