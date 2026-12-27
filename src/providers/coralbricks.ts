import { z } from "zod";

import { parseScaledNumber } from "../lib/docs.ts";
import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.string().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  type: z.string(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  capabilities: z.object({
    tools: z.boolean().nullish(),
    structured_output: z.boolean().nullish(),
    reasoning: z.boolean().nullish(),
  }),
  pricing: z.object({
    currency: z.literal("USD"),
    unit: z.literal("per_1m_tokens"),
    input: priceSchema,
    output: priceSchema,
    cached_input: priceSchema,
    cache_write: priceSchema,
  }),
  lifecycle: z.object({ status: z.string() }).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const catalogModelSchema = z.object({
  slug: z.string(),
  name: z.string(),
  type: z.string(),
  contextWindow: z.string().nullish(),
  inputPerM: z.number().nullish(),
  unit: z.string().nullish(),
  docsUrl: z.string().nullish(),
  products: z.object({ tokenApi: z.boolean() }),
});

const catalogSchema = z.object({ models: z.array(catalogModelSchema).min(1) });

type CatalogModel = z.infer<typeof catalogModelSchema>;

const modalitiesByCatalogType: Record<
  string,
  { input: ModelModality[]; output?: ModelModality[] } | undefined
> = {
  speech: { input: ["text"], output: ["audio"] },
  transcription: { input: ["audio"], output: ["text"] },
  decision: { input: ["text"] },
};

function openWeights(model: CatalogModel | undefined) {
  return model?.docsUrl?.startsWith("https://huggingface.co/")
    ? true
    : undefined;
}

function buildCatalogRecord(model: CatalogModel): ModelRecord {
  return compactObject({
    id: model.slug,
    name: model.name,
    open_weights: openWeights(model),
    pricing: model.unit
      ? undefined
      : compactObject({ input: nonNegativeNumber(model.inputPerM) }),
    limit: compactObject({
      context: parseScaledNumber(model.contextWindow ?? ""),
    }),
    modalities: modalitiesByCatalogType[model.type],
  });
}

function price(value: string | null | undefined) {
  return value === null || value === undefined
    ? undefined
    : nonNegativeNumber(Number(value));
}

export const coralbricksProvider: ProviderDefinition = {
  name: "coralbricks",
  outputDirectory: "data/providers/coralbricks/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(
      "https://inference.coralbricks.ai/v1/models",
      { schema: responseSchema, label: "CoralBricks API error" },
    );

    const models = response.data.filter(
      (model) => model.lifecycle?.status !== "retired",
    );

    progress?.tick(
      `inference.coralbricks.ai/v1/models (${models.length})`,
      true,
    );

    const catalog = await fetchJson(
      "https://www.coralbricks.ai/api/public/models",
      { schema: catalogSchema, label: "CoralBricks public catalog error" },
    );

    progress?.tick(
      `www.coralbricks.ai/api/public/models (${catalog.models.length})`,
      true,
    );

    const catalogById = new Map(
      catalog.models.map((model) => [`coralbricks/${model.slug}`, model]),
    );
    const listedIds = new Set(response.data.map((model) => model.id));

    const listedModels = models.map((model) => {
      const cacheWrite = price(model.pricing.cache_write);

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        open_weights: openWeights(catalogById.get(model.id)),
        features: compactObject({
          attachment: hasAttachmentSource(model.input_modalities),
          reasoning: model.capabilities.reasoning ?? undefined,
          tool_call: model.capabilities.tools ?? undefined,
          structured_output: model.capabilities.structured_output ?? undefined,
        }),
        pricing: compactObject({
          input: price(model.pricing.input),
          output: price(model.pricing.output),
          cache_read: price(model.pricing.cached_input),
          cache_write: cacheWrite === 0 ? undefined : cacheWrite,
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: filterModalities(model.output_modalities),
        }),
      });
    });

    const catalogOnlyModels = [...catalogById]
      .filter(
        ([id, model]) =>
          !listedIds.has(id) &&
          model.products.tokenApi &&
          modalitiesByCatalogType[model.type] !== undefined,
      )
      .map(([, model]) => buildCatalogRecord(model));

    return [...listedModels, ...catalogOnlyModels];
  },
};
