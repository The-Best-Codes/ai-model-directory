import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsUrl = "https://api.vultrinference.com/v1/models";

const fullCatalogUrl = `${modelsUrl}?format=openrouter&output_modalities=all`;

const inputBilledOutputTypes = ["embeddings", "rerank", "decisions"];

const outputModalityAliases: Record<string, string> = {
  speech: "audio",
  transcription: "text",
};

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
    })
    .passthrough()
    .optional(),
  max_length: z.object({ value: z.number() }).optional(),
  supported_parameters: z.record(z.string(), z.unknown()).optional(),
  pricing: z.array(priceSchema).optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  created: z.number().optional(),
  hugging_face_id: z.string().optional(),
  input_modalities: z.array(modalitySchema).optional(),
  output_modalities: z.array(modalitySchema).optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const catalogModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  created: z.number().nullish(),
  hugging_face_id: z.string().nullish(),
  architecture: z.object({
    input_modalities: z.array(z.string()),
    output_modalities: z.array(z.string()),
  }),
  pricing: z.object({ prompt: z.string(), completion: z.string() }),
});

type CatalogModel = z.infer<typeof catalogModelSchema>;

const catalogResponseSchema = z.object({
  data: z.array(catalogModelSchema).min(1),
});

function tokenPrice(
  modalities: readonly z.infer<typeof modalitySchema>[] | undefined,
  type: string,
  modalityTypes: readonly string[] = ["text"],
): number | undefined {
  const entry = modalities
    ?.find((modality) => modalityTypes.includes(modality.type))
    ?.pricing?.find((price) => price.type === type && price.unit === "token");

  return pricePerMillion(entry?.cost_usd);
}

function outputModalities(types: readonly string[] | undefined) {
  return filterModalities(
    types?.map((type) => outputModalityAliases[type] ?? type),
  );
}

function isFreeTextModel(model: CatalogModel | undefined): boolean {
  return (
    model !== undefined &&
    model.architecture.output_modalities.includes("text") &&
    pricePerMillion(model.pricing.prompt) === 0 &&
    pricePerMillion(model.pricing.completion) === 0
  );
}

function buildCatalogRecord(model: CatalogModel): ModelRecord {
  const { input_modalities, output_modalities } = model.architecture;

  return compactObject({
    id: model.id,
    name: model.name,
    release_date: timestampFromUnixSeconds(model.created),
    open_weights: model.hugging_face_id ? true : undefined,
    features: compactObject({
      attachment: hasAttachmentSource(input_modalities),
    }),
    modalities: compactObject({
      input: filterModalities(input_modalities),
      output: outputModalities(output_modalities),
    }),
  });
}

export const vultrProvider: ProviderDefinition = {
  name: "vultr",
  outputDirectory: "data/providers/vultr/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(modelsUrl, {
      schema: responseSchema,
      label: "Vultr API error",
    });

    progress?.tick(
      `api.vultrinference.com/v1/models (${response.data.length})`,
      true,
    );

    const catalog = await fetchJson(fullCatalogUrl, {
      schema: catalogResponseSchema,
      label: "Vultr full catalog API error",
    });

    progress?.tick(
      `api.vultrinference.com/v1/models?format=openrouter (${catalog.data.length})`,
      true,
    );

    const catalogById = new Map(catalog.data.map((model) => [model.id, model]));
    const documentedIds = new Set(response.data.map((model) => model.id));

    const documented = response.data.map((model) => {
      const inputTypes = model.input_modalities?.map((entry) => entry.type);
      const outputTypes = model.output_modalities?.map((entry) => entry.type);
      const textOutput = model.output_modalities?.find(
        (entry) => entry.type === "text",
      );
      const parameters = textOutput?.supported_parameters;
      const free = isFreeTextModel(catalogById.get(model.id));
      const context = model.input_modalities?.find(
        (entry) => entry.type === "text",
      )?.supported_inputs?.max_context_length?.value;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        open_weights: model.hugging_face_id ? true : undefined,
        features: compactObject({
          attachment: hasAttachmentSource(inputTypes),
          reasoning: parameters ? "reasoning" in parameters : undefined,
          tool_call: parameters ? "tools" in parameters : undefined,
          structured_output: parameters
            ? "structured_outputs" in parameters ||
              "response_format" in parameters
            : undefined,
          temperature: parameters ? "temperature" in parameters : undefined,
        }),
        pricing: compactObject({
          input: free
            ? 0
            : (tokenPrice(model.input_modalities, "prompt") ??
              tokenPrice(
                model.output_modalities,
                "completion",
                inputBilledOutputTypes,
              )),
          output: free ? 0 : tokenPrice(model.output_modalities, "completion"),
          cache_read: tokenPrice(model.input_modalities, "cached_prompt"),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(context),
          output: integerGreaterThanZero(textOutput?.max_length?.value),
        }),
        modalities: compactObject({
          input: filterModalities(inputTypes),
          output: outputModalities(outputTypes),
        }),
      });
    });

    return [
      ...documented,
      ...catalog.data
        .filter((model) => !documentedIds.has(model.id))
        .map(buildCatalogRecord),
    ];
  },
};
