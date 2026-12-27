import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  images: z.boolean().nullish(),
  context_length: z.number().nullish(),
  tools: z.boolean().nullish(),
  decisions: z.boolean().nullish(),
  created: z.number().nullish(),
  pricing: z
    .object({
      prompt: z.number().nullish(),
      completion: z.number().nullish(),
      input_cache_read: z.number().nullish(),
      input_cache_write: z.number().nullish(),
      audio: z.number().nullish(),
      image_output: z.number().nullish(),
    })
    .nullish(),
});

const imageModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  edits: z.boolean().nullish(),
  created: z.number().nullish(),
});

type ApiModel = z.infer<typeof apiModelSchema>;
type ImageModel = z.infer<typeof imageModelSchema>;

const textOnly: ModelModality[] = ["text"];
const textAndImage: ModelModality[] = ["text", "image"];
const placeholderCreated = 1704067200;

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });
const imageResponseSchema = z.object({
  data: z.array(imageModelSchema).min(1),
});

function releaseDate(created: number | null | undefined): string | undefined {
  return created === placeholderCreated
    ? undefined
    : timestampFromUnixSeconds(created);
}

function outputModalities(model: ApiModel): ModelModality[] | undefined {
  if (model.decisions !== false) {
    return undefined;
  }

  return model.pricing?.image_output ? textAndImage : textOnly;
}

function buildRecord(model: ApiModel): ModelRecord {
  return compactObject({
    id: model.id,
    name: model.name ?? model.id,
    release_date: releaseDate(model.created),
    features: compactObject({
      attachment: model.images ?? undefined,
      reasoning: model.id.endsWith(":thinking") || undefined,
      tool_call: model.tools ?? undefined,
    }),
    pricing: compactObject({
      input: pricePerMillion(model.pricing?.prompt),
      output: pricePerMillion(model.pricing?.completion),
      cache_read: pricePerMillion(model.pricing?.input_cache_read),
      cache_write: pricePerMillion(model.pricing?.input_cache_write),
      input_audio: pricePerMillion(model.pricing?.audio),
    }),
    limit: compactObject({
      context: integerGreaterThanZero(model.context_length),
    }),
    modalities: compactObject({
      input:
        model.images === true
          ? textAndImage
          : model.images === false
            ? textOnly
            : undefined,
      output: outputModalities(model),
    }),
  });
}

function buildImageRecord(model: ImageModel): ModelRecord {
  return compactObject({
    id: model.id,
    name: model.name ?? model.id,
    release_date: releaseDate(model.created),
    features: compactObject({ attachment: model.edits ?? undefined }),
    modalities: compactObject({
      input:
        model.edits === true
          ? textAndImage
          : model.edits === false
            ? textOnly
            : undefined,
      output: ["image"] satisfies ModelModality[],
    }),
  });
}

export const obscurifyAiProvider: ProviderDefinition = {
  name: "obscurify-ai",
  outputDirectory: "data/providers/obscurify-ai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://obscurify.ai/v1/models", {
      schema: responseSchema,
      label: "Obscurify.ai API error",
    });

    progress?.tick(`obscurify.ai/v1/models (${response.data.length})`, true);

    const imageResponse = await fetchJson(
      "https://obscurify.ai/v1/images/models",
      {
        schema: imageResponseSchema,
        label: "Obscurify.ai image models API error",
      },
    );

    progress?.tick(
      `obscurify.ai/v1/images/models (${imageResponse.data.length})`,
      true,
    );

    return [
      ...response.data.map(buildRecord),
      ...imageResponse.data.map(buildImageRecord),
    ];
  },
};
