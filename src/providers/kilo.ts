import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const gatewayBaseUrl = "https://ai-gateway.kilo.ai/api/v1";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  created: z.number(),
  isFree: z.boolean().optional(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).optional(),
      output_modalities: z.array(z.string()).optional(),
    })
    .optional(),
  top_provider: z
    .object({
      context_length: z.number().nullable().optional(),
      max_completion_tokens: z.number().nullable().optional(),
    })
    .optional(),
  context_length: z.number().nullish(),
  pricing: z
    .object({
      prompt: z.string().optional(),
      completion: z.string().optional(),
      input_cache_read: z.string().optional(),
      input_cache_write: z.string().optional(),
      internal_reasoning: z.string().optional(),
    })
    .optional(),
  supported_parameters: z.array(z.string()).optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const embeddingResponseSchema = z.object({
  models: z.array(z.object({ id: z.string(), name: z.string() })).min(1),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const schemaModalities = new Map([
  ["pdf", "file"],
  ["transcription", "text"],
]);

function modalitiesFrom(values: string[] | undefined) {
  return filterModalities(
    values?.map((value) => schemaModalities.get(value) ?? value),
  );
}

function isPositivePrice(value: string | undefined): boolean {
  return value !== undefined && new Decimal(value).gt(0);
}

function isTokenPriced(model: ApiModel): boolean {
  const hasPromptPrice = isPositivePrice(model.pricing?.prompt);
  const hasCompletionPrice = isPositivePrice(model.pricing?.completion);

  if (!hasPromptPrice && !hasCompletionPrice) {
    return model.isFree ?? model.id.endsWith(":free");
  }

  return model.architecture?.output_modalities?.includes("transcription")
    ? hasPromptPrice && hasCompletionPrice
    : true;
}

function tokenPricing(model: ApiModel): ModelRecord["pricing"] {
  if (!isTokenPriced(model)) {
    return undefined;
  }

  return compactObject({
    input: pricePerMillion(model.pricing?.prompt),
    output: pricePerMillion(model.pricing?.completion),
    reasoning: isPositivePrice(model.pricing?.internal_reasoning)
      ? pricePerMillion(model.pricing?.internal_reasoning)
      : undefined,
    cache_read: pricePerMillion(model.pricing?.input_cache_read),
    cache_write: pricePerMillion(model.pricing?.input_cache_write),
  });
}

function statedOutputLimit(
  maxOutput: number | null | undefined,
  context: number | undefined,
): number | undefined {
  const output = integerGreaterThanZero(maxOutput);
  const placeholders =
    context === undefined
      ? []
      : [context, new Decimal(context).mul(0.9).floor().toNumber()];

  return output !== undefined && placeholders.includes(output)
    ? undefined
    : output;
}

function toModelRecord(model: ApiModel): ModelRecord {
  const parameters = model.supported_parameters ?? [];
  const hasParameter = (...names: string[]) =>
    parameters.length > 0 ? hasAnyString(parameters, ...names) : undefined;
  const context =
    integerGreaterThanZero(model.top_provider?.context_length) ??
    integerGreaterThanZero(model.context_length);

  return compactObject({
    id: model.id,
    name: model.name,
    release_date: timestampFromUnixSeconds(model.created),
    features: compactObject({
      attachment: hasAttachmentSource(model.architecture?.input_modalities),
      reasoning:
        isPositivePrice(model.pricing?.internal_reasoning) ||
        hasParameter("reasoning", "reasoning_effort", "include_reasoning"),
      tool_call: hasParameter("tools", "tool_choice", "parallel_tool_calls"),
      structured_output: hasParameter("structured_outputs", "response_format"),
      temperature: hasParameter("temperature"),
    }),
    pricing: tokenPricing(model),
    limit: compactObject({
      context,
      output: statedOutputLimit(
        model.top_provider?.max_completion_tokens,
        context,
      ),
    }),
    modalities: compactObject({
      input: modalitiesFrom(model.architecture?.input_modalities),
      output: modalitiesFrom(model.architecture?.output_modalities),
    }),
  });
}

export const kiloProvider: ProviderDefinition = {
  name: "kilo",
  outputDirectory: "data/providers/kilo/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const [catalog, transcription, embedding] = await Promise.all([
      fetchJson(`${gatewayBaseUrl}/models`, {
        schema: responseSchema,
        label: "Kilo API error",
      }),
      fetchJson(`${gatewayBaseUrl}/transcription-models`, {
        schema: responseSchema,
        label: "Kilo transcription models error",
      }),
      fetchJson(`${gatewayBaseUrl}/embedding-models`, {
        schema: embeddingResponseSchema,
        label: "Kilo embedding models error",
      }),
    ]);

    progress?.tick(`models (${catalog.data.length})`, true);
    progress?.tick(`transcription-models (${transcription.data.length})`, true);
    progress?.tick(`embedding-models (${embedding.models.length})`, true);

    return [
      ...catalog.data.map(toModelRecord),
      ...transcription.data.map(toModelRecord),
      ...embedding.models.map(({ id, name }) => ({ id, name })),
    ];
  },
};
