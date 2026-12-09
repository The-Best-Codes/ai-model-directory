import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import { filterModalities } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const catalogBaseUrl = "https://www.jalapeno-cloud.ai/token-api/v1/models";

const pricingFields = {
  ITEM_PROMPT_TOKEN: "input",
  ITEM_COMPLETION_TOKEN: "output",
  ITEM_PROMPT_CACHED_TOKEN: "cache_read",
  ITEM_PROMPT_CREATION_INPUT_TOKEN: "cache_write",
  ITEM_PROMPT_CREATION_5M_INPUT_TOKEN: "cache_write",
} as const;

type PricingField = (typeof pricingFields)[keyof typeof pricingFields];

const apiModelSchema = z.object({
  modelId: z.string(),
  modelName: z.string(),
  capabilities: z.object({
    inputTypes: z.array(z.string()).nullish(),
    outputTypes: z.array(z.string()).nullish(),
    functionCalling: z.boolean().nullish(),
    deepThinking: z.boolean().nullish(),
  }),
  createdAt: z.string().nullish(),
  contextLength: z.number().nullish(),
});

const listResponseSchema = z.object({
  data: z.object({ models: z.array(apiModelSchema) }),
});

const priceRowSchema = z.object({
  item: z.string(),
  unit: z.string(),
  factor: z.string(),
  pricePer1m: z.string(),
});

const detailResponseSchema = z.object({
  data: z.object({ priceRows: z.array(priceRowSchema) }),
});

type ApiModel = z.infer<typeof apiModelSchema>;
type PriceRow = z.infer<typeof priceRowSchema>;

function isPricingItem(item: string): item is keyof typeof pricingFields {
  return item in pricingFields;
}

function tokenPricing(rows: PriceRow[]) {
  const firstFactor = rows[0]?.factor;
  const pricing: Partial<Record<PricingField, number>> = {};

  for (const row of rows) {
    if (
      row.factor !== firstFactor ||
      row.unit !== "UNIT_TOKEN" ||
      !isPricingItem(row.item)
    ) {
      continue;
    }

    const field = pricingFields[row.item];
    pricing[field] ??= nonNegativeNumber(Number(row.pricePer1m));
  }

  return compactObject(pricing);
}

async function fetchPriceRows(model: ApiModel) {
  const response = await fetchJson(`${catalogBaseUrl}/${model.modelId}`, {
    schema: detailResponseSchema,
    label: "Jalapeno model detail API error",
  });

  return response.data.priceRows;
}

export const jalapenoProvider: ProviderDefinition = {
  name: "jalapeno",
  outputDirectory: "data/providers/jalapeno/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      `${catalogBaseUrl}?page_num=1&page_size=100`,
      { schema: listResponseSchema, label: "Jalapeno models API error" },
    );

    const models = response.data.models;

    progress?.tick(
      `jalapeno-cloud.ai/token-api/v1/models (${models.length})`,
      true,
    );
    progress?.beginPhase("pricing", models.length);

    return mapWithConcurrency(models, 8, async (model) => {
      const output = filterModalities(model.capabilities.outputTypes);
      const input = filterModalities(model.capabilities.inputTypes);
      const chat =
        output === undefined || (output.length === 1 && output[0] === "text");
      const priceRows = chat
        ? await fetchPriceRows(model).catch(() => undefined)
        : undefined;

      progress?.tick(model.modelName, !chat || priceRows !== undefined);

      return compactObject({
        id: model.modelName,
        name: model.modelName,
        release_date: timestampFromDateInput(model.createdAt),
        features: chat
          ? {
              attachment: (input?.length ?? 0) > 1,
              reasoning: model.capabilities.deepThinking ?? false,
              tool_call: model.capabilities.functionCalling ?? false,
            }
          : undefined,
        pricing: priceRows ? tokenPricing(priceRows) : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.contextLength),
        }),
        modalities: compactObject({
          input,
          output,
        }),
      });
    });
  },
};
