import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.string().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  created: z.number().nullish(),
  type: z.string(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  capabilities: z
    .object({
      tools: z.boolean().nullish(),
      json: z.boolean().nullish(),
      vision: z.boolean().nullish(),
      reasoning: z.boolean().nullish(),
      audio_input: z.boolean().nullish(),
      video_input: z.boolean().nullish(),
      image_output: z.boolean().nullish(),
    })
    .nullish(),
  pricing: z.object({
    input_per_million: priceSchema,
    output_per_million: priceSchema,
    cached_input_per_million: priceSchema,
    audio_input_per_million: priceSchema,
    audio_output_per_million: priceSchema,
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;

function price(value: string | null | undefined) {
  return value === null || value === undefined
    ? undefined
    : nonNegativeNumber(Number(value));
}

function modalitiesFor(model: ApiModel) {
  const capabilities = model.capabilities;

  switch (model.type) {
    case "chat": {
      const input: ModelModality[] = [
        "text",
        ...(capabilities?.vision ? (["image"] as const) : []),
        ...(capabilities?.audio_input ? (["audio"] as const) : []),
        ...(capabilities?.video_input ? (["video"] as const) : []),
      ];
      const output: ModelModality[] = [
        "text",
        ...(capabilities?.image_output ? (["image"] as const) : []),
      ];

      return { input, output };
    }
    case "embedding":
      return { input: ["text" as const] };
    case "image":
      return { input: ["text" as const], output: ["image" as const] };
    case "video":
      return { input: ["text" as const], output: ["video" as const] };
    default:
      return undefined;
  }
}

export const gisooProvider: ProviderDefinition = {
  name: "gisoo",
  outputDirectory: "data/providers/gisoo/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://gisoo.pro/api/v1/models", {
      schema: responseSchema,
      label: "Gisoo API error",
    });

    progress?.tick(`gisoo.pro/api/v1/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const modalities = modalitiesFor(model);
      const capabilities = model.capabilities;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features:
          model.type === "chat"
            ? compactObject({
                attachment: hasAttachmentSupport(modalities?.input),
                reasoning: capabilities?.reasoning ?? undefined,
                tool_call: capabilities?.tools ?? undefined,
                structured_output: capabilities?.json ?? undefined,
              })
            : undefined,
        pricing: compactObject({
          input: price(model.pricing.input_per_million),
          output: price(model.pricing.output_per_million),
          cache_read: price(model.pricing.cached_input_per_million),
          input_audio: price(model.pricing.audio_input_per_million),
          output_audio: price(model.pricing.audio_output_per_million),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities,
      });
    });
  },
};
