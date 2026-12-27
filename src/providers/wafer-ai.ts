import Decimal from "decimal.js";
import { z } from "zod";

import { markdownTables } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const waferPricingSchema = z.object({
  currency: z.string(),
  input_cents_per_million: z.number(),
  input_microcents_per_million: z.number().optional(),
  output_cents_per_million: z.number(),
  output_microcents_per_million: z.number().optional(),
  cache_read_cents_per_million: z.number(),
  cache_read_microcents_per_million: z.number().optional(),
});

const waferCapabilitiesSchema = z.object({
  vision: z.boolean(),
  tools: z.boolean(),
  reasoning: z.boolean(),
  chat_completions: z
    .object({
      json_schema: z.boolean().optional(),
    })
    .optional(),
});

const waferInfoSchema = z.object({
  display_name: z.string(),
  description: z.string(),
  tier: z.string(),
  context_length: z.number(),
  max_output_tokens: z.number().nullable().optional(),
  capabilities: waferCapabilitiesSchema,
  pricing: waferPricingSchema,
});

const apiModelSchema = z.object({
  id: z.string(),
  owned_by: z.string(),
  max_model_len: z.number(),
  wafer: waferInfoSchema,
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

function dollarsPerMillion(
  cents: number,
  exactMicrocents: number | undefined,
): number {
  return exactMicrocents === undefined
    ? new Decimal(cents).div(100).toNumber()
    : new Decimal(exactMicrocents).div(100_000_000).toNumber();
}

function parseOpenWeightIds(text: string): Set<string> {
  const table = markdownTables(text).find(
    ([header]) => header?.[0] === "Model ID" && header[2] === "Open weights",
  );
  const ids = (table ?? [])
    .slice(1)
    .flatMap(([id, , weights]) => (id && weights?.includes("/") ? [id] : []));

  if (ids.length === 0) {
    throw new Error("Wafer open weights table was not found");
  }

  return new Set(ids);
}

function inputModalities(vision: boolean, description: string) {
  const input: ModelModality[] = ["text"];

  if (vision) {
    input.push("image");

    if (/\bvideo input\b/i.test(description)) {
      input.push("video");
    }
  }

  return input;
}

export const waferAiProvider: ProviderDefinition = {
  name: "wafer-ai",
  outputDirectory: "data/providers/wafer-ai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://pass.wafer.ai/v1/models", {
      schema: responseSchema,
      label: "Wafer API error",
    });

    progress?.tick(`pass.wafer.ai/v1/models (${response.data.length})`, true);

    const documentation = await fetchText(
      "https://docs.wafer.ai/serverless.md",
      { label: "Wafer docs error" },
    );
    const openWeightIds = parseOpenWeightIds(documentation);

    progress?.tick(`docs.wafer.ai/serverless.md (${openWeightIds.size})`, true);

    return response.data.map((model) => {
      const wafer = model.wafer;
      const caps = wafer.capabilities;

      return compactObject({
        id: model.id,
        name: wafer.display_name,
        open_weights: openWeightIds.has(model.id) || undefined,
        features: compactObject({
          attachment: caps.vision,
          tool_call: caps.tools,
          reasoning: caps.reasoning,
          structured_output: caps.chat_completions?.json_schema,
          temperature: true,
        }),
        pricing: compactObject({
          input: dollarsPerMillion(
            wafer.pricing.input_cents_per_million,
            wafer.pricing.input_microcents_per_million,
          ),
          output: dollarsPerMillion(
            wafer.pricing.output_cents_per_million,
            wafer.pricing.output_microcents_per_million,
          ),
          cache_read: dollarsPerMillion(
            wafer.pricing.cache_read_cents_per_million,
            wafer.pricing.cache_read_microcents_per_million,
          ),
        }),
        limit: compactObject({
          context: wafer.context_length,
          output: integerGreaterThanZero(wafer.max_output_tokens),
        }),
        modalities: compactObject({
          input: inputModalities(caps.vision, wafer.description),
          output: ["text"] as ModelModality[],
        }),
      });
    });
  },
};
