import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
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
      sources: z.object({ values: z.array(z.string()).optional() }).optional(),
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
  is_ready: z.boolean().optional(),
  input_modalities: z.array(modalitySchema),
  output_modalities: z.array(modalitySchema),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

type ApiModality = z.infer<typeof modalitySchema>;

function tokenPrice(modality: ApiModality | undefined, type: string) {
  const entry = modality?.pricing?.find(
    (price) => price.type === type && price.unit === "token",
  );

  return pricePerMillion(entry?.cost_usd);
}

function acceptsInput(modality: ApiModality) {
  return modality.supported_inputs?.sources?.values?.length !== 0;
}

export const confidentialAiProvider: ProviderDefinition = {
  name: "confidential-ai",
  outputDirectory: "data/providers/confidential-ai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.confidential.ai/v1/provider/models",
      {
        schema: responseSchema,
        label: "Confidential AI API error",
      },
    );
    const models = response.data.filter((model) => model.is_ready !== false);

    if (models.length === 0) {
      throw new Error("Confidential AI API returned no ready models");
    }

    progress?.tick(
      `api.confidential.ai/v1/provider/models (${models.length})`,
      true,
    );

    return models.map((model) => {
      const textInput = model.input_modalities.find(
        (modality) => modality.type === "text",
      );
      const textOutput = model.output_modalities.find(
        (modality) => modality.type === "text",
      );
      const parameters = textOutput?.supported_parameters ?? {};
      const input = filterModalities(
        model.input_modalities
          .filter(acceptsInput)
          .map((modality) => modality.type),
      );

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        open_weights: model.hugging_face_id ? true : undefined,
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: "reasoning" in parameters || undefined,
          tool_call: "tools" in parameters || undefined,
          structured_output: "structured_outputs" in parameters || undefined,
          temperature: "temperature" in parameters || undefined,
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
          input,
          output: filterModalities(
            model.output_modalities.map((modality) => modality.type),
          ),
        }),
      });
    });
  },
};
