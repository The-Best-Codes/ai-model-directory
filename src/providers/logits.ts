import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modalitySchema = z.object({
  type: z.string(),
  supported_inputs: z
    .object({
      max_context_length: z.object({ value: z.number() }).nullish(),
    })
    .nullish(),
  max_length: z.object({ value: z.number() }).nullish(),
  supported_parameters: z.record(z.string(), z.unknown()).nullish(),
  pricing: z
    .array(
      z.object({ type: z.string(), unit: z.string(), cost_usd: z.string() }),
    )
    .nullish(),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  hugging_face_id: z.string().nullish(),
  input_modalities: z.array(modalitySchema),
  output_modalities: z.array(modalitySchema),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModality = z.infer<typeof modalitySchema>;

function tokenPrice(modality: ApiModality | undefined, type: string) {
  const entry = modality?.pricing?.find(
    (price) => price.type === type && price.unit === "token",
  );

  return pricePerMillion(entry?.cost_usd);
}

export const logitsProvider: ProviderDefinition = {
  name: "logits",
  outputDirectory: "data/providers/logits/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.logits.com/models", {
      schema: responseSchema,
      label: "Logits API error",
    });

    progress?.tick(`api.logits.com/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const inputTypes = model.input_modalities.map((entry) => entry.type);
      const outputTypes = model.output_modalities.map((entry) => entry.type);
      const textInput = model.input_modalities.find(
        (entry) => entry.type === "text",
      );
      const textOutput = model.output_modalities.find(
        (entry) => entry.type === "text",
      );
      const parameters = textOutput?.supported_parameters;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        open_weights: model.hugging_face_id ? true : undefined,
        features: compactObject({
          attachment: hasAttachmentSource(inputTypes),
          ...(parameters && {
            reasoning: "reasoning" in parameters || undefined,
            tool_call: "tools" in parameters || undefined,
            structured_output: "structured_outputs" in parameters || undefined,
            temperature: "temperature" in parameters,
          }),
        }),
        pricing: compactObject({
          input: tokenPrice(textInput, "prompt"),
          output: tokenPrice(textOutput, "completion"),
          cache_read: tokenPrice(textInput, "cached_prompt"),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(
            textInput?.supported_inputs?.max_context_length?.value,
          ),
          output: integerGreaterThanZero(textOutput?.max_length?.value),
        }),
        modalities: compactObject({
          input: filterModalities(inputTypes),
          output: filterModalities(outputTypes),
        }),
      });
    });
  },
};
