import { z } from "zod";

import { fetchJson, withBearerToken } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { filterModalities, hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number(),
  metadata: z
    .object({
      context_length: z.number().nullish(),
      max_tokens: z.number().nullish(),
      pricing: z
        .object({
          input_tokens: z.number().nullish(),
          output_tokens: z.number().nullish(),
          cache_read_tokens: z.number().nullish(),
        })
        .nullish(),
      tags: z.array(z.string()).optional(),
    })
    .nullable()
    .optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

const catalogModelSchema = z.object({
  model_name: z.string(),
  tags: z.array(z.string()).nullish(),
  create_ts: z.string().nullish(),
});

const catalogResponseSchema = z.array(catalogModelSchema);

function buildModalities(tags: readonly string[]) {
  const has = (...expected: string[]) => hasAnyString(tags, ...expected);
  const input = [
    has("chat", "embed", "image-gen", "video-gen", "tts") ? "text" : "",
    has("vision", "vlm") ? "image" : "",
    has("stt", "input-audio") ? "audio" : "",
    has("input-video") ? "video" : "",
  ];
  const output = [
    has("chat", "stt") ? "text" : "",
    has("image-gen") ? "image" : "",
    has("video-gen") ? "video" : "",
    has("tts") ? "audio" : "",
  ];

  return compactObject({
    input: filterModalities(input),
    output: filterModalities(output),
  });
}

export const deepinfraProvider: ProviderDefinition = {
  name: "deepinfra",
  outputDirectory: "data/providers/deepinfra/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const [response, catalog] = await Promise.all([
      fetchJson("https://api.deepinfra.com/v1/models", {
        schema: responseSchema,
        headers: withBearerToken(process.env.DEEPINFRA_API_KEY),
        label: "DeepInfra API error",
      }),
      fetchJson("https://api.deepinfra.com/models/list", {
        schema: catalogResponseSchema,
        label: "DeepInfra model catalog error",
      }),
    ]);
    const catalogById = new Map(
      catalog.map((model) => [model.model_name, model]),
    );

    progress?.tick(
      `api.deepinfra.com/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const tags = model.metadata?.tags;
      const details = catalogById.get(model.id);
      const catalogTags = details?.tags ?? undefined;
      const isChat = tags !== undefined && hasAnyString(tags, "chat");

      return compactObject({
        id: model.id,
        name: model.id,
        release_date:
          model.created > 0
            ? timestampFromUnixSeconds(model.created)
            : timestampFromDateInput(details?.create_ts, { rejectEpoch: true }),
        features: compactObject({
          attachment:
            tags !== undefined ? hasAnyString(tags, "vision") : undefined,
          reasoning:
            tags !== undefined
              ? hasAnyString(tags, "reasoning", "reasoning_effort")
              : undefined,
          tool_call:
            isChat && catalogTags
              ? hasAnyString(catalogTags, "tools")
              : undefined,
          structured_output:
            isChat && catalogTags
              ? hasAnyString(catalogTags, "structured-output", "json")
              : undefined,
        }),
        pricing: compactObject({
          input: nonNegativeNumber(model.metadata?.pricing?.input_tokens),
          output: nonNegativeNumber(model.metadata?.pricing?.output_tokens),
          cache_read: nonNegativeNumber(
            model.metadata?.pricing?.cache_read_tokens,
          ),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.metadata?.context_length),
          output: integerGreaterThanZero(model.metadata?.max_tokens),
        }),
        modalities: tags
          ? buildModalities([...tags, ...(catalogTags ?? [])])
          : undefined,
      });
    });
  },
};
