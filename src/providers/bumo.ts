import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  category: z.string(),
  created: z.number().nullish(),
  context_length: z.number().nullish(),
  capabilities: z.array(z.string()).nullish(),
  pricing: z.object({
    unit: z.string(),
    input: z.number().nullish(),
    output: z.number().nullish(),
    cache_read: z.number().nullish(),
    cache_write_5m: z.number().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;

function modalitiesFor(
  model: ApiModel,
): { input: ModelModality[]; output?: ModelModality[] } | undefined {
  switch (model.category) {
    case "chat":
      return {
        input: hasAnyString(model.capabilities, "vision")
          ? ["text", "image"]
          : ["text"],
        output: ["text"],
      };
    case "embedding":
    case "rerank":
      return { input: ["text"] };
    case "image":
      return { input: ["text"], output: ["image"] };
    default:
      return undefined;
  }
}

export const bumoProvider: ProviderDefinition = {
  name: "bumo",
  outputDirectory: "data/providers/bumo/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://router.bumo.ai/v1/models", {
      schema: responseSchema,
      label: "Bumo Router API error",
    });

    progress?.tick(`router.bumo.ai/v1/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const capabilities = model.capabilities;
      const tokenPriced = model.pricing.unit === "/MTok";

      return compactObject({
        id: model.id,
        name: model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features:
          model.category === "chat"
            ? {
                attachment: hasAnyString(capabilities, "vision"),
                reasoning: hasAnyString(capabilities, "reasoning"),
                tool_call: hasAnyString(capabilities, "tools"),
              }
            : undefined,
        pricing: tokenPriced
          ? compactObject({
              input: nonNegativeNumber(model.pricing.input),
              output: nonNegativeNumber(model.pricing.output),
              cache_read: nonNegativeNumber(model.pricing.cache_read),
              cache_write: nonNegativeNumber(model.pricing.cache_write_5m),
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
        }),
        modalities: modalitiesFor(model),
      });
    });
  },
};
