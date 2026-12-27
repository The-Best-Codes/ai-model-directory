import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  context_length: z.number().nullish(),
  max_output_length: z.number().nullish(),
  pricing: z.object({
    prompt: z.string().nullish(),
    completion: z.string().nullish(),
    input_cache_read: z.string().nullish(),
    input_cache_write: z.string().nullish(),
  }),
  supported_parameters: z.array(z.string()).nullish(),
  supported_features: z.array(z.string()).nullish(),
  hugging_face_id: z.string().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

const placeholderOutputShare = 0.9;
const catalogPaths = ["models", "embeddings/models"];

function buildPricing(model: ApiModel): ModelRecord["pricing"] {
  const input = pricePerMillion(model.pricing.prompt);
  const output = pricePerMillion(model.pricing.completion);

  if (!input && !output) {
    return undefined;
  }

  return compactObject({
    input,
    output,
    cache_read: pricePerMillion(model.pricing.input_cache_read),
    cache_write: pricePerMillion(model.pricing.input_cache_write),
  });
}

function buildLimit(model: ApiModel): ModelRecord["limit"] {
  const context = integerGreaterThanZero(model.context_length);
  const output = integerGreaterThanZero(model.max_output_length);
  const isPlaceholder =
    context !== undefined &&
    output !== undefined &&
    new Decimal(context).mul(placeholderOutputShare).floor().lte(output);

  return compactObject({
    context,
    output: isPlaceholder ? undefined : output,
  });
}

function buildRecord(model: ApiModel): ModelRecord {
  const input = filterModalities(model.input_modalities);
  const output = filterModalities(
    model.output_modalities?.map((modality) =>
      modality === "transcription" ? "text" : modality,
    ),
  );
  const listed = (
    values: readonly string[] | null | undefined,
    ...names: string[]
  ) => (values?.length ? hasAnyString(values, ...names) : undefined);

  return compactObject({
    id: model.id,
    name: model.name ?? model.id,
    open_weights: model.hugging_face_id ? true : undefined,
    features: compactObject({
      attachment: hasAttachmentSupport(input),
      reasoning: listed(model.supported_features, "reasoning"),
      tool_call: listed(model.supported_features, "tools"),
      structured_output: listed(
        model.supported_features,
        "structured_outputs",
        "json_mode",
      ),
      temperature: listed(model.supported_parameters, "temperature"),
    }),
    pricing: buildPricing(model),
    limit: buildLimit(model),
    modalities: compactObject({ input, output }),
  });
}

export const phalaProvider: ProviderDefinition = {
  name: "phala",
  outputDirectory: "data/providers/phala/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", catalogPaths.length);

    const catalogs = await Promise.all(
      catalogPaths.map(async (path) => {
        const response = await fetchJson(
          `https://inference.phala.com/v1/${path}`,
          { schema: responseSchema, label: "Phala API error" },
        );

        progress?.tick(
          `inference.phala.com/v1/${path} (${response.data.length})`,
          true,
        );

        return response.data;
      }),
    );

    return catalogs.flat().map(buildRecord);
  },
};
