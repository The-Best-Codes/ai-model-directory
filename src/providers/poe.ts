import { z } from "zod";

import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import { fetchJson } from "../lib/http.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const pricingSchema = z
  .object({
    prompt: z.string().nullable().optional(),
    completion: z.string().nullable().optional(),
    input_cache_read: z.string().nullable().optional(),
    input_cache_write: z.string().nullable().optional(),
  })
  .nullable();

const apiModelSchema = z.object({
  id: z.string(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).optional(),
      output_modalities: z.array(z.string()).optional(),
    })
    .optional(),
  supported_features: z.array(z.string()).optional(),
  pricing: pricingSchema.optional(),
  context_window: z
    .object({
      context_length: z.number().nullable().optional(),
      max_output_tokens: z.number().nullable().optional(),
    })
    .nullable()
    .optional(),
  context_length: z.number().nullable().optional(),
  metadata: z
    .object({
      display_name: z.string().optional(),
    })
    .optional(),
  reasoning: z
    .object({
      required: z.boolean().optional(),
      supports_reasoning_effort: z.boolean().optional(),
    })
    .nullable()
    .optional(),
  parameters: z
    .array(
      z.object({
        name: z.string(),
      }),
    )
    .optional(),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const minimumTokenContext = 3_000;

const reasoningParameters = [
  "enable_reasoning",
  "enable_thinking",
  "reasoning_effort",
  "reasoning_enabled",
  "show_reasoning",
  "thinking_budget",
  "thinking_display",
  "thinking_level",
];

function contextLength(model: ApiModel) {
  const context = integerGreaterThanZero(
    model.context_window?.context_length ?? model.context_length,
  );

  return context !== undefined && context >= minimumTokenContext
    ? context
    : undefined;
}

function buildModalities(model: ApiModel) {
  const input = filterModalities(model.architecture?.input_modalities);
  const output = filterModalities(model.architecture?.output_modalities);
  const isUnclassified =
    !model.pricing &&
    contextLength(model) === undefined &&
    input?.join() === "text" &&
    output?.join() === "text";

  return isUnclassified ? {} : { input, output };
}

function buildPricing(pricing: ApiModel["pricing"]) {
  const input = pricePerMillion(pricing?.prompt);
  const output = pricePerMillion(pricing?.completion);

  if (input === undefined || output === undefined) {
    return undefined;
  }

  return compactObject({
    input,
    output,
    cache_read: pricePerMillion(pricing?.input_cache_read),
    cache_write: pricePerMillion(pricing?.input_cache_write),
  });
}

export const poeProvider: ProviderDefinition = {
  name: "poe",
  outputDirectory: "data/providers/poe/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.poe.com/v1/models", {
      schema: responseSchema,
      label: "Poe API error",
    });

    progress?.tick(`api.poe.com/v1/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const { input, output } = buildModalities(model);
      const parameterNames = model.parameters?.map(({ name }) => name);

      return compactObject({
        id: model.id,
        name: model.metadata?.display_name?.trim() || model.id,
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning:
            Boolean(model.reasoning) ||
            hasAnyString(parameterNames, ...reasoningParameters) ||
            undefined,
          tool_call:
            hasAnyString(model.supported_features, "tools") || undefined,
          temperature: hasAnyString(parameterNames, "temperature") || undefined,
        }),
        pricing: buildPricing(model.pricing),
        limit: compactObject({
          context: contextLength(model),
          output: integerGreaterThanZero(
            model.context_window?.max_output_tokens,
          ),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
