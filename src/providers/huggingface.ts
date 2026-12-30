import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, withBearerToken } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const providerEntrySchema = z.object({
  status: z.string().optional(),
  context_length: z.number().optional(),
  max_completion_tokens: z.number().nullish(),
  pricing: z
    .object({
      input: z.number().optional(),
      output: z.number().optional(),
      input_cache_read: z.number().nullish(),
      input_cache_write: z.number().nullish(),
    })
    .optional(),
  supported_parameters: z.array(z.string()).nullish(),
  supports_tools: z.boolean().optional(),
  supports_structured_output: z.boolean().optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).optional(),
      output_modalities: z.array(z.string()).optional(),
    })
    .optional(),
  reasoning: z.object({}).passthrough().nullish(),
  providers: z.array(providerEntrySchema).optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ProviderEntry = z.infer<typeof providerEntrySchema>;

const hubModelsSchema = z
  .array(
    z.object({
      id: z.string(),
      createdAt: z.string().optional(),
      tags: z.array(z.string()).optional(),
      inferenceProviderMapping: z
        .array(
          z.object({
            provider: z.string(),
            status: z.string(),
            task: z.string(),
          }),
        )
        .optional(),
    }),
  )
  .min(1);

type HubModel = z.infer<typeof hubModelsSchema>[number];

const routedProviders = [
  "openrouter",
  "amazon-bedrock",
  "baseten",
  "cerebras",
  "cloudflare",
  "cohere",
  "coreweave",
  "deepinfra",
  "digitalocean",
  "featherless-ai",
  "fireworks-ai",
  "groq",
  "liquid",
  "mistral",
  "moonshotai",
  "nebius",
  "novita",
  "parasail",
  "perplexity",
  "primeintellect",
  "reka",
  "tencent",
  "together",
  "z-ai",
];

const sdkOnlyProviders = new Set([
  "fal-ai",
  "hf-inference",
  "replicate",
  "wavespeed",
]);

const taskModalities = new Map<string, NonNullable<ModelRecord["modalities"]>>([
  ["feature-extraction", { input: ["text"] }],
  ["automatic-speech-recognition", { input: ["audio"], output: ["text"] }],
  ["text-to-speech", { input: ["text"], output: ["audio"] }],
]);

const weightTags = ["safetensors", "pytorch", "gguf"];

function hubModelsUrl(): URL {
  const url = new URL("https://huggingface.co/api/models");

  url.searchParams.set("inference_provider", routedProviders.join(","));
  url.searchParams.set("limit", "1000");

  for (const field of ["createdAt", "inferenceProviderMapping", "tags"]) {
    url.searchParams.append("expand[]", field);
  }

  return url;
}

function hasOpenWeights(model: HubModel | undefined): true | undefined {
  return hasAnyString(model?.tags, ...weightTags) || undefined;
}

function parseNonChatModel(model: HubModel): ModelRecord | undefined {
  const modalities = model.inferenceProviderMapping
    ?.filter(
      (entry) =>
        entry.status === "live" && !sdkOnlyProviders.has(entry.provider),
    )
    .map((entry) => taskModalities.get(entry.task))
    .find((entry) => entry !== undefined);

  return modalities
    ? compactObject({
        id: model.id,
        name: model.id,
        release_date: timestampFromDateInput(model.createdAt),
        open_weights: hasOpenWeights(model),
        modalities,
      })
    : undefined;
}

function listedPrice(provider: ProviderEntry): Decimal | undefined {
  const { input, output } = provider.pricing ?? {};

  return input !== undefined && output !== undefined
    ? new Decimal(input).add(output)
    : undefined;
}

function medianPricing(providers: ProviderEntry[]): ProviderEntry["pricing"] {
  const priced = providers
    .flatMap((provider) => {
      const price = listedPrice(provider);
      return price ? [{ price, pricing: provider.pricing }] : [];
    })
    .sort((left, right) => left.price.comparedTo(right.price));

  return priced[Math.floor((priced.length - 1) / 2)]?.pricing;
}

function statedOutputLimit(provider: ProviderEntry): number | undefined {
  const output = integerGreaterThanZero(provider.max_completion_tokens);
  const context = integerGreaterThanZero(provider.context_length);

  if (output === undefined || context === undefined) {
    return output;
  }

  return new Decimal(context).mul(0.9).floor().gt(output) ? output : undefined;
}

function largest(values: (number | undefined)[]): number | undefined {
  const known = values.filter((value) => value !== undefined);
  return known.length > 0 ? Math.max(...known) : undefined;
}

function supportedByAny(values: (boolean | undefined)[]): boolean | undefined {
  const known = values.filter((value) => value !== undefined);
  return known.length > 0 ? known.includes(true) : undefined;
}

export const huggingfaceProvider: ProviderDefinition = {
  name: "huggingface",
  outputDirectory: "data/providers/huggingface/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(
      "https://router.huggingface.co/v1/models",
      {
        schema: responseSchema,
        headers: withBearerToken(process.env.HF_TOKEN),
        label: "Hugging Face API error",
      },
    );

    progress?.tick(
      `router.huggingface.co/v1/models (${response.data.length})`,
      true,
    );

    const hubModels = await fetchJson(hubModelsUrl(), {
      schema: hubModelsSchema,
      label: "Hugging Face Hub API error",
    });

    progress?.tick(`huggingface.co/api/models (${hubModels.length})`, true);

    const hubModelsById = new Map(hubModels.map((model) => [model.id, model]));

    const chatModels = response.data.map((model): ModelRecord => {
      const providers = (model.providers ?? []).filter(
        (provider) => provider.status !== "error",
      );
      const pricing = medianPricing(providers);
      const input = filterModalities(model.architecture?.input_modalities);
      const output = filterModalities(model.architecture?.output_modalities);

      return compactObject({
        id: model.id,
        name: model.id,
        release_date: timestampFromUnixSeconds(model.created),
        open_weights: hasOpenWeights(hubModelsById.get(model.id)),
        features: compactObject({
          attachment: hasAttachmentSource(model.architecture?.input_modalities),
          reasoning: model.reasoning != null,
          tool_call: supportedByAny(
            providers.map((provider) => provider.supports_tools),
          ),
          structured_output: supportedByAny(
            providers.map((provider) => provider.supports_structured_output),
          ),
          temperature: supportedByAny(
            providers.map((provider) =>
              provider.supported_parameters?.length
                ? provider.supported_parameters.includes("temperature")
                : undefined,
            ),
          ),
        }),
        pricing: compactObject({
          input: nonNegativeNumber(pricing?.input),
          output: nonNegativeNumber(pricing?.output),
          cache_read: nonNegativeNumber(pricing?.input_cache_read),
          cache_write: nonNegativeNumber(pricing?.input_cache_write),
        }),
        limit: compactObject({
          context: largest(
            providers.map((provider) =>
              integerGreaterThanZero(provider.context_length),
            ),
          ),
          output: largest(providers.map(statedOutputLimit)),
        }),
        modalities: compactObject({ input, output }),
      });
    });

    const chatModelIds = new Set(chatModels.map((model) => model.id));
    const nonChatModels = hubModels
      .filter((model) => !chatModelIds.has(model.id))
      .map(parseNonChatModel)
      .filter((model) => model !== undefined);

    return [...chatModels, ...nonChatModels];
  },
};
