import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsUrl = "https://gisoo.pro/api/v1/models";
const placeholderOutputShare = 0.9;

const priceSchema = z.string().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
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
      image_input: z.boolean().nullish(),
      unsupported_params: z.array(z.string()).nullish(),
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

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const audioFamilyResponseSchema = z.object({
  data: z.array(z.object({ id: z.string() })),
});

type ApiModel = z.infer<typeof apiModelSchema>;
type Modalities = { input?: ModelModality[]; output?: ModelModality[] };

function price(value: string | null | undefined) {
  return value === null || value === undefined
    ? undefined
    : nonNegativeNumber(Number(value));
}

function inputPrice(model: ApiModel) {
  const input = price(model.pricing.input_per_million);

  return model.type === "image" && input === 0 ? undefined : input;
}

function outputLimit(model: ApiModel) {
  const context = integerGreaterThanZero(model.context_length);
  const output = integerGreaterThanZero(model.max_output_tokens);

  if (context === undefined || output === undefined) {
    return output;
  }

  const placeholder = new Decimal(context).mul(placeholderOutputShare).floor();

  return placeholder.lte(output) ? undefined : output;
}

function inputModalities(model: ApiModel): ModelModality[] | undefined {
  const { vision, image_input, audio_input, video_input } =
    model.capabilities ?? {};
  const imageInput = image_input ?? vision;

  if (typeof imageInput !== "boolean" && !audio_input && !video_input) {
    return undefined;
  }

  return [
    "text",
    ...(imageInput ? (["image"] as const) : []),
    ...(audio_input ? (["audio"] as const) : []),
    ...(video_input ? (["video"] as const) : []),
  ];
}

function modalitiesFor(
  model: ApiModel,
  transcriptionIds: ReadonlySet<string>,
  speechIds: ReadonlySet<string>,
): Modalities | undefined {
  const input = inputModalities(model);

  switch (model.type) {
    case "chat":
      return {
        input,
        output: model.capabilities?.image_output ? ["text", "image"] : ["text"],
      };
    case "embedding":
      return { input };
    case "image":
      return { input, output: ["image"] };
    case "video":
      return { input, output: ["video"] };
    case "music":
      return { input, output: ["audio"] };
    case "audio":
      if (transcriptionIds.has(model.id)) {
        return { input: ["audio"], output: ["text"] };
      }

      return speechIds.has(model.id)
        ? { input: ["text"], output: ["audio"] }
        : undefined;
    default:
      return undefined;
  }
}

type FetchProgress = Parameters<ProviderDefinition["fetchModels"]>[0];

async function fetchAudioFamilyIds(
  type: "audio_stt" | "audio_tts",
  progress: FetchProgress,
) {
  const { data } = await fetchJson(`${modelsUrl}?type=${type}`, {
    schema: audioFamilyResponseSchema,
    label: `Gisoo ${type} API error`,
  });

  progress?.tick(`${type} models (${data.length})`, true);
  return new Set(data.map(({ id }) => id));
}

export const gisooProvider: ProviderDefinition = {
  name: "gisoo",
  outputDirectory: "data/providers/gisoo/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson(modelsUrl, {
      schema: responseSchema,
      label: "Gisoo API error",
    });

    progress?.tick(`gisoo.pro/api/v1/models (${response.data.length})`, true);

    const transcriptionIds = await fetchAudioFamilyIds("audio_stt", progress);
    const speechIds = await fetchAudioFamilyIds("audio_tts", progress);

    return response.data.map((model) => {
      const modalities = modalitiesFor(model, transcriptionIds, speechIds);
      const capabilities = model.capabilities;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        features:
          model.type === "chat"
            ? compactObject({
                attachment: hasAttachmentSupport(modalities?.input),
                reasoning: capabilities?.reasoning ?? undefined,
                tool_call: capabilities?.tools ?? undefined,
                structured_output: capabilities?.json ?? undefined,
                temperature: capabilities?.unsupported_params?.includes(
                  "temperature",
                )
                  ? false
                  : undefined,
              })
            : undefined,
        pricing: compactObject({
          input: inputPrice(model),
          output: price(model.pricing.output_per_million),
          cache_read: price(model.pricing.cached_input_per_million),
          input_audio: price(model.pricing.audio_input_per_million),
          output_audio: price(model.pricing.audio_output_per_million),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: outputLimit(model),
        }),
        modalities,
      });
    });
  },
};
