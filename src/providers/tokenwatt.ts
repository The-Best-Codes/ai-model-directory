import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.object({
  type: z.string(),
  unit: z.string().optional(),
  cost_usd: z.string(),
});

const modalitySchema = z.object({
  type: z.string(),
  supported_inputs: z
    .object({
      max_context_length: z.object({ value: z.number() }).optional(),
      sources: z.object({ values: z.array(z.string()) }).optional(),
    })
    .optional(),
  max_length: z.object({ value: z.number() }).optional(),
  supported_parameters: z.record(z.string(), z.unknown()).optional(),
  pricing: z.array(priceSchema).optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  hugging_face_id: z.string().nullish(),
  input_modalities: z.array(modalitySchema),
  output_modalities: z.array(modalitySchema),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModality = z.infer<typeof modalitySchema>;

function acceptedModalities(modalities: readonly ApiModality[]) {
  return modalities.filter(
    (modality) => modality.supported_inputs?.sources?.values.length !== 0,
  );
}

function tokenPrice(modalities: readonly ApiModality[], type: string) {
  const entry = modalities
    .find((modality) => modality.type === "text")
    ?.pricing?.find((price) => price.type === type && price.unit === "token");

  return pricePerMillion(entry?.cost_usd);
}

export const tokenwattProvider: ProviderDefinition = {
  name: "tokenwatt",
  outputDirectory: "data/providers/tokenwatt/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.tokenwatt.io/v1/models", {
      schema: responseSchema,
      label: "TokenWatt API error",
    });

    progress?.tick(
      `api.tokenwatt.io/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const inputModalities = acceptedModalities(model.input_modalities);
      const inputTypes = inputModalities.map((entry) => entry.type);
      const outputTypes = model.output_modalities.map((entry) => entry.type);
      const textOutput = model.output_modalities.find(
        (entry) => entry.type === "text",
      );
      const parameters = textOutput?.supported_parameters;
      const context = inputModalities.find((entry) => entry.type === "text")
        ?.supported_inputs?.max_context_length?.value;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        open_weights: model.hugging_face_id ? true : undefined,
        features: parameters
          ? {
              attachment: hasAttachmentSource(inputTypes) ?? false,
              reasoning: "reasoning" in parameters,
              tool_call: "tools" in parameters,
              structured_output:
                "structured_outputs" in parameters ||
                "response_format" in parameters,
              temperature: "temperature" in parameters,
            }
          : undefined,
        pricing: compactObject({
          input: tokenPrice(inputModalities, "prompt"),
          output: tokenPrice(model.output_modalities, "completion"),
          cache_read: tokenPrice(inputModalities, "cached_prompt"),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(context),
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
