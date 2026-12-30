import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
} from "../lib/model.ts";
import { filterModalities } from "./helpers.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const modalityMap = new Map<string, ModelModality>([
  ["text", "text"],
  ["image", "image"],
  ["audio", "audio"],
  ["video", "video"],
  ["file", "file"],
  ["document", "file"],
  ["3d", "file"],
]);

const cacheReadLabels = ["Implicit cache read", "Cached input"];

const pricingEntrySchema = z.object({
  prompt: z.string(),
  completion: z.string(),
  input_cache_read: z.string().optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string(),
  type: z.string().nullable().optional(),
  input_modalities: z.array(z.string()).nullable().optional(),
  output_modalities: z.array(z.string()).nullable().optional(),
  features: z.array(z.string()).nullable().optional(),
  structured_output: z.string().nullable().optional(),
  context_window: z.number().nullable().optional(),
  context_length: z.number().nullable().optional(),
  max_output_tokens: z.number().nullable().optional(),
  hugging_face_id: z.string().nullish(),
  model_released_at: z.string().nullable().optional(),
  supported_parameters: z
    .array(z.union([z.string(), z.object({ name: z.string() })]))
    .nullish(),
  pricing: z
    .union([pricingEntrySchema, z.array(pricingEntrySchema)])
    .nullable()
    .optional(),
  pricing_rows: z.array(z.object({ label: z.string(), value: z.string() })),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

function parseModalities(
  values: readonly string[] | null | undefined,
): ModelModality[] | undefined {
  return filterModalities(
    values?.map((value) => {
      const mapped = modalityMap.get(value.trim().toLowerCase());
      return mapped ?? value;
    }),
  );
}

function buildPricing(model: ApiModel): ModelRecord["pricing"] {
  const base = Array.isArray(model.pricing) ? model.pricing[0] : model.pricing;
  const rows = new Map(
    model.pricing_rows.map(({ label, value }) => [label, value]),
  );

  if (!base || !(rows.has("Input") || rows.has("Text input"))) {
    return undefined;
  }

  const lowestTierPrice = (label: string) => {
    const amount = rows.get(label)?.match(/\$([\d.]+)/)?.[1];

    return amount === undefined ? undefined : new Decimal(amount).toNumber();
  };

  return compactObject({
    input: pricePerMillion(base.prompt),
    output: rows.has("Output") ? pricePerMillion(base.completion) : undefined,
    cache_read: cacheReadLabels.some((label) => rows.has(label))
      ? pricePerMillion(base.input_cache_read)
      : undefined,
    input_audio: lowestTierPrice("Input: audio"),
    output_audio: lowestTierPrice("Output: audio"),
  });
}

export const empiriolabsProvider: ProviderDefinition = {
  name: "empiriolabs",
  outputDirectory: "data/providers/empiriolabs/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.empiriolabs.ai/v1/models", {
      schema: responseSchema,
      label: "EmpirioLabs API error",
    });

    progress?.tick(
      `api.empiriolabs.ai/v1/models (${response.data.length})`,
      true,
    );

    const models = response.data.map((model) => {
      const input = parseModalities(model.input_modalities);
      const output = parseModalities(model.output_modalities);
      const features = new Set(
        model.features?.map((feature) => feature.trim().toLowerCase()),
      );
      const parameters = new Set(
        model.supported_parameters?.map((parameter) =>
          typeof parameter === "string" ? parameter : parameter.name,
        ),
      );

      return compactObject({
        id: model.id,
        name: model.display_name,
        release_date: timestampFromDateInput(model.model_released_at),
        open_weights: model.hugging_face_id ? true : undefined,
        features: compactObject({
          attachment: input?.some((modality) => modality !== "text"),
          reasoning: features.has("reasoning") ? true : undefined,
          tool_call:
            features.has("function_calling") ||
            features.has("tool_use") ||
            features.has("tools") ||
            parameters.has("tools")
              ? true
              : undefined,
          structured_output:
            model.structured_output === "json_object" ||
            model.structured_output === "json_schema" ||
            features.has("structured_output") ||
            features.has("json_mode")
              ? true
              : model.structured_output === "none"
                ? false
                : undefined,
          temperature: parameters.has("temperature") ? true : undefined,
        }),
        pricing: buildPricing(model),
        limit: compactObject({
          context: integerGreaterThanZero(
            model.context_window ?? model.context_length,
          ),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: compactObject({ input, output }),
      });
    });

    if (!models.some((model) => model.pricing)) {
      throw new Error("EmpirioLabs API returned no recognizable token prices");
    }

    return models;
  },
};
