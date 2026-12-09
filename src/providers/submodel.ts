import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { filterModalities, hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const milliDollarsPerDollar = new Decimal(1000);

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  category: z.string(),
  context_length: z.number().nullish(),
  max_output_length: z.number().nullish(),
  pricing: z.object({
    prompt: z.number().nullish(),
    completion: z.number().nullish(),
  }),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  supported_features: z.array(z.string()).nullish(),
  ready: z.boolean(),
});

const responseSchema = z.object({
  data: z.object({ items: z.array(apiModelSchema) }),
});

function dollarsPerMillion(value: number | null | undefined) {
  return value === null || value === undefined || value < 0
    ? undefined
    : new Decimal(value).div(milliDollarsPerDollar).toNumber();
}

export const submodelProvider: ProviderDefinition = {
  name: "submodel",
  outputDirectory: "data/providers/submodel/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.submodel.ai/api/v1/public/models",
      { schema: responseSchema, label: "SubModel models API error" },
    );

    const models = response.data.items.filter((model) => model.ready);

    progress?.tick(
      `api.submodel.ai/api/v1/public/models (${models.length})`,
      true,
    );

    return models.map((model) => {
      const llm = model.category === "LLM";
      const input = filterModalities(model.input_modalities);

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        features: llm
          ? {
              attachment: (input?.length ?? 0) > 1,
              reasoning: hasAnyString(model.supported_features, "reasoning"),
              tool_call: hasAnyString(model.supported_features, "tools"),
            }
          : undefined,
        pricing: llm
          ? compactObject({
              input: dollarsPerMillion(model.pricing.prompt),
              output: dollarsPerMillion(model.pricing.completion),
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_length),
        }),
        modalities: compactObject({
          input,
          output: filterModalities(model.output_modalities),
        }),
      });
    });
  },
};
