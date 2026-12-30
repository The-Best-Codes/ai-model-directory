import Decimal from "decimal.js";
import { z } from "zod";

import { markdownTables } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const nanoDollarsPerDollar = new Decimal(1_000_000_000);
const placeholderOutputShare = 0.9;

const priceSchema = z.number().nullish();

const dimensionsSchema = z.object({
  input_per_mtok_ndollars: priceSchema,
  output_per_mtok_ndollars: priceSchema,
  cache_read_per_mtok_ndollars: priceSchema,
  cache_write_per_mtok_ndollars: priceSchema,
  cache_write_5m_per_mtok_ndollars: priceSchema,
  audio_input_per_mtok_ndollars: priceSchema,
  audio_output_per_mtok_ndollars: priceSchema,
});

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
  available: z.boolean(),
  model_class: z.string().nullish(),
  pricing: z
    .object({
      unit: z.string(),
      currency: z.literal("USD"),
      dimensions: dimensionsSchema,
    })
    .nullish(),
  reasoning_efforts: z.array(z.string()).nullish(),
  capabilities: z.object({
    tools: z.boolean().nullish(),
    audio_output_only: z.boolean().nullish(),
  }),
  architecture: z.object({
    input_modalities: z.array(z.string()),
    output_modalities: z.array(z.string()),
  }),
  context_length: z.number().nullish(),
  top_provider: z
    .object({ max_completion_tokens: z.number().nullish() })
    .nullish(),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

function dollars(nanoDollars: number | null | undefined) {
  return nanoDollars === null || nanoDollars === undefined || nanoDollars < 0
    ? undefined
    : new Decimal(nanoDollars).div(nanoDollarsPerDollar).toNumber();
}

function parseModelNames(text: string) {
  const names = new Map<string, string>();

  for (const [header, ...rows] of markdownTables(text)) {
    const nameColumn = header?.indexOf("Model") ?? -1;
    const idColumn = header?.indexOf("ID") ?? -1;

    if (nameColumn === -1 || idColumn === -1) continue;

    for (const row of rows) {
      const name = row[nameColumn];
      const id = row[idColumn];

      if (name && id) names.set(id, name);
    }
  }

  if (names.size === 0) {
    throw new Error("SayGM model price tables were not found");
  }

  return names;
}

function buildPricing(
  model: ApiModel,
  modalities: NonNullable<ModelRecord["modalities"]>,
): ModelRecord["pricing"] {
  if (model.pricing?.unit !== "ndollars_per_mtok") {
    return undefined;
  }

  const { dimensions } = model.pricing;

  return compactObject({
    input: dollars(dimensions.input_per_mtok_ndollars),
    output: model.capabilities.audio_output_only
      ? undefined
      : dollars(dimensions.output_per_mtok_ndollars),
    cache_read: dollars(dimensions.cache_read_per_mtok_ndollars),
    cache_write: dollars(
      dimensions.cache_write_per_mtok_ndollars ??
        dimensions.cache_write_5m_per_mtok_ndollars,
    ),
    input_audio: modalities.input?.includes("audio")
      ? dollars(dimensions.audio_input_per_mtok_ndollars)
      : undefined,
    output_audio: modalities.output?.includes("audio")
      ? dollars(dimensions.audio_output_per_mtok_ndollars)
      : undefined,
  });
}

function buildLimit(model: ApiModel): ModelRecord["limit"] {
  const window = integerGreaterThanZero(model.context_length);
  const output = integerGreaterThanZero(
    model.top_provider?.max_completion_tokens,
  );

  if (model.capabilities.audio_output_only) {
    return compactObject({ input: window, output });
  }

  const isPlaceholderOutput =
    window !== undefined &&
    output !== undefined &&
    new Decimal(output).gte(new Decimal(window).mul(placeholderOutputShare));

  return compactObject({
    context: window,
    output: isPlaceholderOutput ? undefined : output,
  });
}

export const saygmProvider: ProviderDefinition = {
  name: "saygm",
  outputDirectory: "data/providers/saygm/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.saygm.com/v1/models", {
      schema: responseSchema,
      label: "SayGM API error",
    });

    const models = response.data.filter((model) => model.available);

    if (models.length === 0) {
      throw new Error("SayGM API returned no available models");
    }

    progress?.tick(`api.saygm.com/v1/models (${models.length})`, true);

    const names = parseModelNames(
      await fetchText("https://saygm.com/models.md", {
        label: "SayGM model prices page error",
      }),
    );

    progress?.tick(`saygm.com/models.md (${names.size})`, true);

    return models.map((model) => {
      const modalities = compactObject({
        input: filterModalities(model.architecture.input_modalities),
        output: filterModalities(model.architecture.output_modalities),
      });

      return compactObject({
        id: model.id,
        name: names.get(model.id) ?? model.display_name ?? model.id,
        open_weights: model.model_class === "open" ? true : undefined,
        features: compactObject({
          attachment: hasAttachmentSupport(modalities.input),
          reasoning: model.reasoning_efforts?.length ? true : undefined,
          tool_call: model.capabilities.tools ?? undefined,
        }),
        pricing: buildPricing(model, modalities),
        limit: buildLimit(model),
        modalities,
      });
    });
  },
};
