import Decimal from "decimal.js";
import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { filterModalities, hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiUrl = "https://api.deepinfra.com";

const centsPerTokenToDollarsPerMillion = 10_000;

const placeholderOutputShare = 0.9;

const catalogModelSchema = z.object({
  model_name: z.string(),
  type: z.string(),
  tags: z.array(z.string()).nullish(),
  pricing: z
    .object({
      type: z.string(),
      discount: z.number().nullish(),
      discount_ends_at: z.number().nullish(),
      cents_per_input_token: z.number().nullish(),
      cents_per_output_token: z.number().nullish(),
      rate_per_input_token_cached: z.number().nullish(),
      rate_per_explicit_cache_write_token: z
        .record(z.string(), z.number())
        .nullish(),
    })
    .nullish(),
  max_tokens: z.number().nullish(),
  deprecated: z.number().nullish(),
  create_ts: z.string().nullish(),
  private: z.number().nullish(),
});

const hostedModelsSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      hugging_face_id: z.string().nullish(),
      output_modalities: z.array(
        z.object({
          supported_parameters: z.record(z.string(), z.unknown()).nullish(),
          max_length: z.object({ value: z.number() }).nullish(),
        }),
      ),
    }),
  ),
});

const modelDetailsSchema = z.object({
  in_schema: z.object({
    properties: z.record(z.string(), z.object({ type: z.string().optional() })),
  }),
});

type CatalogModel = z.infer<typeof catalogModelSchema>;
type HostedModel = z.infer<typeof hostedModelsSchema>["data"][number];

const outputByType: Record<string, ModelModality> = {
  "text-generation": "text",
  "automatic-speech-recognition": "text",
  "text-to-image": "image",
  "text-to-video": "video",
  "text-to-speech": "audio",
  "text-to-music": "audio",
};

const schemaDescribedTypes = new Set([
  "text-to-image",
  "text-to-video",
  "text-to-music",
  "zero-shot-image-classification",
]);

const inputParameterPatterns: readonly [ModelModality, RegExp][] = [
  ["text", /^(prompt|video_prompt|instruction)$/],
  ["image", /image|_frame(_url)?$|^media$/],
  ["video", /videos?$|^media$/],
  ["audio", /audios?$/],
];

function inputFromTags(model: CatalogModel): ModelModality[] | undefined {
  if (model.type === "automatic-speech-recognition") {
    return ["audio"];
  }

  const has = (tag: string) => hasAnyString(model.tags, tag);

  return filterModalities([
    "text",
    has("multimodal") ? "image" : "",
    has("input-audio") ? "audio" : "",
    has("input-video") ? "video" : "",
  ]);
}

async function fetchInputFromSchema(id: string) {
  const details = await fetchJson(`${apiUrl}/models/${id}`, {
    schema: modelDetailsSchema,
    label: `DeepInfra model details error (${id})`,
  }).catch(() => undefined);
  const parameters = Object.entries(details?.in_schema.properties ?? {})
    .filter(([, { type }]) => type === "string" || type === "array")
    .map(([name]) => name);

  return filterModalities(
    inputParameterPatterns
      .filter(([, pattern]) => parameters.some((name) => pattern.test(name)))
      .map(([modality]) => modality),
  );
}

function buildPricing({ type, pricing }: CatalogModel, now: number) {
  const billedPerToken =
    pricing?.type === "tokens" || type === "embeddings" || type === "reranker";

  if (!pricing || !billedPerToken) {
    return undefined;
  }

  const discountActive =
    !pricing.discount_ends_at || pricing.discount_ends_at > now;
  const multiplier = new Decimal(1).minus(
    discountActive ? (pricing.discount ?? 0) : 0,
  );
  const price = (cents: number | null | undefined, rate?: number | null) =>
    typeof cents === "number" && typeof rate === "number"
      ? new Decimal(cents)
          .mul(centsPerTokenToDollarsPerMillion)
          .mul(rate)
          .mul(multiplier)
          .toSignificantDigits(6)
          .toNumber()
      : undefined;

  return compactObject({
    input: price(pricing.cents_per_input_token, 1),
    output: price(pricing.cents_per_output_token, 1),
    cache_read: price(
      pricing.cents_per_input_token,
      pricing.rate_per_input_token_cached,
    ),
    cache_write: price(
      pricing.cents_per_input_token,
      pricing.rate_per_explicit_cache_write_token?.["5m"],
    ),
  });
}

function buildFeatures(model: CatalogModel, hosted: HostedModel | undefined) {
  if (model.type !== "text-generation" || !model.tags?.length) {
    return undefined;
  }

  const has = (...tags: string[]) => hasAnyString(model.tags, ...tags);
  const parameters = hosted?.output_modalities[0]?.supported_parameters;

  return compactObject({
    attachment: has("multimodal"),
    reasoning: has("reasoning")
      ? true
      : has("non-reasoning")
        ? false
        : undefined,
    tool_call: has("tools"),
    structured_output: has("structured-output", "json"),
    temperature: parameters?.temperature ? true : undefined,
  });
}

function outputLimit(hosted: HostedModel | undefined, context?: number) {
  const output = integerGreaterThanZero(
    hosted?.output_modalities[0]?.max_length?.value,
  );

  if (!output || !context) {
    return output;
  }

  return new Decimal(context).mul(placeholderOutputShare).floor().gt(output)
    ? output
    : undefined;
}

export const deepinfraProvider: ProviderDefinition = {
  name: "deepinfra",
  outputDirectory: "data/providers/deepinfra/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const [catalog, hostedModels] = await Promise.all([
      fetchJson(`${apiUrl}/models/list`, {
        schema: z.array(catalogModelSchema),
        label: "DeepInfra model catalog error",
      }),
      fetchJson(`${apiUrl}/openrouter/models`, {
        schema: hostedModelsSchema,
        label: "DeepInfra hosted models error",
      }),
    ]);
    const now = Date.now() / 1000;
    const available = catalog.filter(
      (model) =>
        !model.private && (!model.deprecated || model.deprecated > now),
    );

    if (available.length === 0) {
      throw new Error("DeepInfra model catalog returned no available models");
    }

    progress?.tick(`api.deepinfra.com/models/list (${available.length})`, true);
    progress?.tick(
      `api.deepinfra.com/openrouter/models (${hostedModels.data.length})`,
      true,
    );

    const hostedById = new Map(
      hostedModels.data.map((model) => [model.id, model]),
    );
    const models = await mapWithConcurrency(available, 5, async (model) => {
      const hosted = hostedById.get(model.model_name);
      const context = integerGreaterThanZero(model.max_tokens);
      const output = outputByType[model.type];

      return compactObject({
        id: model.model_name,
        name: model.model_name,
        release_date: timestampFromDateInput(model.create_ts, {
          rejectEpoch: true,
        }),
        open_weights:
          hosted?.hugging_face_id && model.type !== "decision"
            ? true
            : undefined,
        features: buildFeatures(model, hosted),
        pricing: buildPricing(model, now),
        limit: compactObject({
          context,
          output: outputLimit(hosted, context),
        }),
        modalities: compactObject({
          input: schemaDescribedTypes.has(model.type)
            ? await fetchInputFromSchema(model.model_name)
            : inputFromTags(model),
          output: output ? [output] : undefined,
        }),
      });
    });

    progress?.tick("api.deepinfra.com/models/{name}", true);

    return models;
  },
};
