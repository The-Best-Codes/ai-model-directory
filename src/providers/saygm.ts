import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const nanoDollarsPerDollar = new Decimal(1_000_000_000);

const priceSchema = z.number().nullish();

const dimensionsSchema = z.object({
  input_per_mtok_ndollars: priceSchema,
  output_per_mtok_ndollars: priceSchema,
  cache_read_per_mtok_ndollars: priceSchema,
  cache_write_5m_per_mtok_ndollars: priceSchema,
});

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
  available: z.boolean(),
  pricing: z.object({
    unit: z.string(),
    currency: z.literal("USD"),
    dimensions: dimensionsSchema,
  }),
  price_range: z
    .object({ route_ceiling: z.object({ dimensions: dimensionsSchema }) })
    .nullish(),
  reasoning_efforts: z.array(z.string()).nullish(),
  capabilities: z.object({
    vision: z.boolean().nullish(),
    tools: z.boolean().nullish(),
    image_output: z.boolean().nullish(),
    image_generation: z.boolean().nullish(),
    video_generation: z.boolean().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function dollars(nanoDollars: number | null | undefined) {
  return nanoDollars === null || nanoDollars === undefined || nanoDollars < 0
    ? undefined
    : new Decimal(nanoDollars).div(nanoDollarsPerDollar).toNumber();
}

export const saygmProvider: ProviderDefinition = {
  name: "saygm",
  outputDirectory: "data/providers/saygm/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.saygm.com/v1/models", {
      schema: responseSchema,
      label: "SayGM API error",
    });

    const models = response.data.filter((model) => model.available);

    progress?.tick(`api.saygm.com/v1/models (${models.length})`, true);

    return models.map((model) => {
      const capabilities = model.capabilities;
      const tokenPriced = model.pricing.unit === "ndollars_per_mtok";
      const dimensions =
        model.price_range?.route_ceiling.dimensions ?? model.pricing.dimensions;
      const output: ModelModality[] = capabilities.video_generation
        ? ["video"]
        : capabilities.image_generation
          ? ["image"]
          : capabilities.image_output
            ? ["text", "image"]
            : ["text"];

      return compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
        features: compactObject({
          attachment: capabilities.vision ?? undefined,
          reasoning: model.reasoning_efforts ? true : undefined,
          tool_call: capabilities.tools ?? undefined,
        }),
        pricing: tokenPriced
          ? compactObject({
              input: dollars(dimensions.input_per_mtok_ndollars),
              output: dollars(dimensions.output_per_mtok_ndollars),
              cache_read: dollars(dimensions.cache_read_per_mtok_ndollars),
              cache_write: dollars(dimensions.cache_write_5m_per_mtok_ndollars),
            })
          : undefined,
        modalities: {
          input: capabilities.vision
            ? (["text", "image"] as ModelModality[])
            : (["text"] as ModelModality[]),
          output,
        },
      });
    });
  },
};
