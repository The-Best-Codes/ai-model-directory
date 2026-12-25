import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  architecture: z.object({
    input_modalities: z.array(z.string()),
    output_modalities: z.array(z.string()),
  }),
  supported_parameters: z.array(z.string()).nullish(),
  supports_reasoning: z.boolean().nullish(),
  supports_tools: z.boolean().nullish(),
  top_provider: z
    .object({
      context_length: z.number().nullish(),
      max_completion_tokens: z.number().nullish(),
    })
    .nullish(),
  pricing: z.object({
    prompt: z.string().nullish(),
    completion: z.string().nullish(),
    input_cache_read: z.string().nullish(),
    input_cache_write: z.string().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

// The API lists PDF input as "pdf"; the directory calls it "file".
function inputModalities(values: readonly string[]): string[] {
  return values.map((value) =>
    value.trim().toLowerCase() === "pdf" ? "file" : value,
  );
}

// Models whose reasoning is always on expose no reasoning parameter, so the
// id is checked too (o-series, "-reasoning" / "-thinking" variants, never
// "-non-reasoning").
function isReasoningModel(id: string): boolean {
  return (
    /^openai\/o\d/.test(id) || /(?<!non)-(reasoning|thinking)(-|$)/.test(id)
  );
}

export const martllmProvider: ProviderDefinition = {
  name: "martllm",
  outputDirectory: "data/providers/martllm/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.martllm.com/v1/models", {
      schema: responseSchema,
      label: "MartLLM API error",
    });

    progress?.tick(`api.martllm.com/v1/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const input = filterModalities(
        inputModalities(model.architecture.input_modalities),
      );
      const output = filterModalities(model.architecture.output_modalities);
      const supportedParameters = model.supported_parameters ?? [];

      return compactObject({
        id: model.id,
        // No release_date: the API's "created" is when MartLLM listed the
        // model, not when its maker released it.
        name: model.display_name ?? model.id,
        features: compactObject({
          attachment: hasAttachmentSource(model.architecture.input_modalities),
          reasoning:
            (model.supports_reasoning ?? undefined) ||
            hasAnyString(
              supportedParameters,
              "reasoning",
              "reasoning_effort",
              "include_reasoning",
            ) ||
            isReasoningModel(model.id),
          tool_call:
            (model.supports_tools ?? undefined) ||
            hasAnyString(supportedParameters, "tools", "tool_choice"),
          structured_output: hasAnyString(
            supportedParameters,
            "structured_outputs",
            "response_format",
          ),
          temperature: hasAnyString(supportedParameters, "temperature"),
        }),
        pricing: compactObject({
          input: pricePerMillion(model.pricing.prompt),
          output: pricePerMillion(model.pricing.completion),
          cache_read: pricePerMillion(model.pricing.input_cache_read),
          cache_write: pricePerMillion(model.pricing.input_cache_write),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(
            model.top_provider?.context_length ??
              model.context_length ??
              undefined,
          ),
          output: integerGreaterThanZero(
            model.top_provider?.max_completion_tokens ??
              model.max_output_tokens ??
              undefined,
          ),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
