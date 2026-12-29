import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ModelRecord } from "../schema.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const placeholderOutputShare = new Decimal(0.9);

const chatCategories = new Set(["text", "vision"]);

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  context_length: z.number().nullish(),
  max_output_length: z.number().nullish(),
  supported_sampling_parameters: z.array(z.string()).nullish(),
  supported_features: z.array(z.string()).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const tokenPricesSchema = z.object({
  price_input: z.number().nullish(),
  price_output: z.number().nullish(),
  price_input_cached: z.number().nullish(),
  price_input_cache_write: z.number().nullish(),
});

const catalogModelSchema = tokenPricesSchema.extend({
  id: z.string(),
  category: z.string(),
  price_unit: z.string().nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  shared_capacity_prices: tokenPricesSchema.nullish(),
});

const catalogSchema = z.object({ models: z.array(catalogModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;
type CatalogModel = z.infer<typeof catalogModelSchema>;

function buildPricing(entry: CatalogModel | undefined): ModelRecord["pricing"] {
  if (entry?.price_unit !== "per_1m_tokens") {
    return undefined;
  }

  const prices = entry.shared_capacity_prices ?? entry;

  return compactObject({
    input: prices.price_input ?? undefined,
    output: chatCategories.has(entry.category)
      ? (prices.price_output ?? undefined)
      : undefined,
    cache_read: prices.price_input_cached ?? undefined,
    cache_write: prices.price_input_cache_write ?? undefined,
  });
}

function buildLimit(model: ApiModel): ModelRecord["limit"] {
  const context = integerGreaterThanZero(model.context_length);
  const output = integerGreaterThanZero(model.max_output_length);
  const isPlaceholder =
    context !== undefined &&
    output !== undefined &&
    placeholderOutputShare.mul(context).floor().lte(output);

  return compactObject({
    context,
    output: isPlaceholder ? undefined : output,
  });
}

function buildInputModalities(
  model: ApiModel,
  entry: CatalogModel | undefined,
) {
  const parameters = entry?.supported_parameters;

  return filterModalities([
    ...(model.input_modalities ?? []),
    ...(hasAnyString(parameters, "image_input", "image") ? ["image"] : []),
    ...(hasAnyString(parameters, "audio_input") ? ["audio"] : []),
    ...(hasAnyString(parameters, "video_reference") ? ["video"] : []),
  ]);
}

export const runcrateProvider: ProviderDefinition = {
  name: "runcrate",
  outputDirectory: "data/providers/runcrate/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.runcrate.ai/v1/models", {
      schema: responseSchema,
      label: "Runcrate API error",
    });

    progress?.tick(`api.runcrate.ai/v1/models (${response.data.length})`, true);

    const catalog = await fetchJson(
      "https://www.runcrate.ai/api/models/catalog",
      { schema: catalogSchema, label: "Runcrate model catalog error" },
    );
    const catalogById = new Map(
      catalog.models.map((entry) => [entry.id, entry]),
    );

    progress?.tick(
      `runcrate.ai/api/models/catalog (${catalog.models.length})`,
      true,
    );

    return response.data.map((model) => {
      const entry = catalogById.get(model.id);
      const features = model.supported_features;
      const samplingParameters = model.supported_sampling_parameters;
      const input = buildInputModalities(model, entry);

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        features:
          entry && chatCategories.has(entry.category)
            ? compactObject({
                attachment: hasAttachmentSupport(input),
                reasoning: hasAnyString(features, "reasoning"),
                tool_call: hasAnyString(features, "tools"),
                structured_output: hasAnyString(
                  features,
                  "structured_outputs",
                  "json_mode",
                ),
                temperature: samplingParameters?.length
                  ? hasAnyString(samplingParameters, "temperature")
                  : undefined,
              })
            : undefined,
        pricing: buildPricing(entry),
        limit: buildLimit(model),
        modalities: compactObject({
          input,
          output: filterModalities(model.output_modalities),
        }),
      });
    });
  },
};
