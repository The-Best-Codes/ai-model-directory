import Decimal from "decimal.js";
import { z } from "zod";

import { documentationTimestamp } from "../lib/docs.ts";
import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const placeholderOutputShare = new Decimal(0.9);

const endpointPricingSchema = z.object({
  prompt: z.number().nullish(),
  completion: z.number().nullish(),
  cacheRead: z.number().nullish(),
  cacheWrite: z.number().nullish(),
  audio: z.object({ input: z.number().nullish() }).nullish(),
});

const endpointSchema = z.object({
  provider: z.string(),
  providerSlug: z.string(),
  supportsPtb: z.boolean(),
  pricing: endpointPricingSchema.optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  contextLength: z.number().nullish(),
  maxOutput: z.number().nullish(),
  description: z.string().nullish(),
  inputModalities: z.array(z.string()).optional().default([]),
  outputModalities: z.array(z.string()).optional().default([]),
  supportedParameters: z.array(z.string()).optional().default([]),
  endpoints: z.array(endpointSchema).optional().default([]),
});

const responseSchema = z.object({
  data: z.object({ models: z.array(apiModelSchema).min(1) }),
});

type Endpoint = z.infer<typeof endpointSchema>;

function pickPricing(endpoints: readonly Endpoint[]) {
  const billable = endpoints.filter((entry) => entry.supportsPtb);
  const helicone = billable.find((entry) => entry.providerSlug === "helicone");
  return (helicone ?? billable[0])?.pricing;
}

function buildLimit(model: z.infer<typeof apiModelSchema>) {
  const context = integerGreaterThanZero(model.contextLength);
  const output = integerGreaterThanZero(model.maxOutput);
  const isPlaceholderOutput =
    context !== undefined &&
    output !== undefined &&
    placeholderOutputShare.mul(context).floor().lte(output);

  return compactObject({
    context,
    output: isPlaceholderOutput ? undefined : output,
  });
}

function statedKnowledgeCutoff(description: string | null | undefined) {
  return documentationTimestamp(
    description?.match(/cut-?off: ([a-z]+ (?:\d{1,2}, )?\d{4})/i)?.[1],
  );
}

export const heliconeProvider: ProviderDefinition = {
  name: "helicone",
  outputDirectory: "data/providers/helicone/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://jawn.helicone.ai/v1/public/model-registry/models",
      {
        schema: responseSchema,
        label: "Helicone API error",
      },
    );

    progress?.tick(
      `jawn.helicone.ai/v1/public/model-registry/models (${response.data.models.length})`,
      true,
    );

    return response.data.models.map((model) => {
      const input = filterModalities(model.inputModalities);
      const output = filterModalities(model.outputModalities);
      const pricing = pickPricing(model.endpoints);

      return compactObject({
        id: model.id,
        name: model.name,
        knowledge_cutoff: statedKnowledgeCutoff(model.description),
        features: compactObject({
          attachment: hasAttachmentSource(model.inputModalities),
          reasoning:
            hasAnyString(
              model.supportedParameters,
              "reasoning",
              "reasoning_effort",
              "include_reasoning",
            ) || undefined,
          tool_call: hasAnyString(
            model.supportedParameters,
            "tools",
            "tool_choice",
            "parallel_tool_calls",
          ),
          structured_output: hasAnyString(
            model.supportedParameters,
            "structured_outputs",
            "response_format",
          ),
          temperature: hasAnyString(model.supportedParameters, "temperature"),
        }),
        pricing: compactObject({
          input: nonNegativeNumber(pricing?.prompt),
          output: nonNegativeNumber(pricing?.completion),
          cache_read: nonNegativeNumber(pricing?.cacheRead),
          cache_write: nonNegativeNumber(pricing?.cacheWrite),
          input_audio: nonNegativeNumber(pricing?.audio?.input),
        }),
        limit: buildLimit(model),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
