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
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  hugging_face_id: z.string().nullish(),
  created: z.number().optional(),
  context_length: z.number().nullish(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).optional(),
      output_modalities: z.array(z.string()).optional(),
    })
    .optional(),
  pricing: z
    .object({
      prompt: z.string().optional(),
      completion: z.string().optional(),
      input_cache_read: z.string().optional(),
      input_cache_write: z.string().optional(),
      internal_reasoning: z.string().optional(),
    })
    .optional(),
  top_provider: z
    .object({
      context_length: z.number().nullish(),
      max_completion_tokens: z.number().nullish(),
    })
    .optional(),
  supported_parameters: z.array(z.string()).optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

function isPricedPerGeneration(model: ApiModel): boolean {
  const hasNonTextOutput = model.architecture?.output_modalities?.some(
    (modality) => modality !== "text",
  );

  return (
    hasNonTextOutput === true &&
    pricePerMillion(model.pricing?.prompt) === 0 &&
    pricePerMillion(model.pricing?.completion) === 0
  );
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

export const clineProvider: ProviderDefinition = {
  name: "cline",
  outputDirectory: "data/providers/cline/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.cline.bot/api/v1/ai/cline/models",
      {
        schema: responseSchema,
        label: "Cline API error",
      },
    );

    progress?.tick(
      `api.cline.bot/api/v1/ai/cline/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const supportedParameters = model.supported_parameters ?? [];
      const hasParameter = (...names: string[]) =>
        supportedParameters.length > 0
          ? hasAnyString(supportedParameters, ...names)
          : undefined;
      const context =
        integerGreaterThanZero(model.top_provider?.context_length) ??
        integerGreaterThanZero(model.context_length);
      const reasoningPrice = pricePerMillion(model.pricing?.internal_reasoning);

      return compactObject({
        id: model.id,
        name: model.name,
        release_date: timestampFromUnixSeconds(model.created),
        open_weights: model.hugging_face_id ? true : undefined,
        features: compactObject({
          attachment: hasAttachmentSource(model.architecture?.input_modalities),
          reasoning:
            reasoningPrice !== undefined ||
            hasParameter("reasoning", "reasoning_effort", "include_reasoning"),
          tool_call: hasParameter("tools", "tool_choice"),
          structured_output: hasParameter(
            "structured_outputs",
            "response_format",
          ),
          temperature: hasParameter("temperature"),
        }),
        pricing: isPricedPerGeneration(model)
          ? undefined
          : compactObject({
              input: pricePerMillion(model.pricing?.prompt),
              output: pricePerMillion(model.pricing?.completion),
              reasoning: reasoningPrice,
              cache_read: pricePerMillion(model.pricing?.input_cache_read),
              cache_write: pricePerMillion(model.pricing?.input_cache_write),
            }),
        limit: compactObject({
          context,
          output: statedOutputLimit(
            model.top_provider?.max_completion_tokens,
            context,
          ),
        }),
        modalities: compactObject({
          input: filterModalities(model.architecture?.input_modalities),
          output: filterModalities(model.architecture?.output_modalities),
        }),
      });
    });
  },
};
