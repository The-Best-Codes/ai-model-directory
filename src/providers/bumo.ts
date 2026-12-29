import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const dollarPriceSchema = z
  .string()
  .regex(/^\$\d+(\.\d+)?$/)
  .transform((value) => new Decimal(value.slice(1)).toNumber());

const apiModelSchema = z.object({
  id: z.string(),
  category: z.string(),
  context_length: z.number().nullish(),
  capabilities: z.array(z.string()).nullish(),
  pricing: z.object({
    unit: z.string(),
    input: z.number().nullish(),
    output: z.number().nullish(),
    cache_read: z.number().nullish(),
    cache_write_5m: z.number().nullish(),
    cache_write: z.number().nullish(),
  }),
  token_pricing: z
    .object({
      unit: z.literal("/1M tokens"),
      input: dollarPriceSchema,
      text_output: dollarPriceSchema,
    })
    .nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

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
      return { input: ["text", "image"], output: ["image"] };
    default:
      return undefined;
  }
}

function pricingFor(model: ApiModel): ModelRecord["pricing"] {
  if (model.token_pricing) {
    return {
      input: model.token_pricing.input,
      output: model.token_pricing.text_output,
    };
  }

  if (model.pricing.unit !== "/MTok") {
    return undefined;
  }

  return compactObject({
    input: nonNegativeNumber(model.pricing.input),
    output: nonNegativeNumber(model.pricing.output),
    cache_read: nonNegativeNumber(model.pricing.cache_read),
    cache_write: nonNegativeNumber(
      model.pricing.cache_write_5m ?? model.pricing.cache_write,
    ),
  });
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

      return compactObject({
        id: model.id,
        name: model.id,
        features:
          model.category === "chat"
            ? {
                attachment: hasAnyString(capabilities, "vision"),
                reasoning: hasAnyString(capabilities, "reasoning"),
                tool_call: hasAnyString(capabilities, "tools"),
              }
            : undefined,
        pricing: pricingFor(model),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
        }),
        modalities: modalitiesFor(model),
      });
    });
  },
};
