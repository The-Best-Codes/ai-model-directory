import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";

import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsUrl = "https://api.mnnai.ru/v1/models";
const creditRateUrl = "https://mnnai.ru/files/main_pricing.js";

const responseSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string(),
        type: z.union([z.string(), z.array(z.string())]),
        vision: z.boolean().optional(),
        audio: z.boolean().optional(),
        function_calling: z.boolean().optional(),
        reasoning_effort: z.boolean().optional(),
        pricing: z.object({
          type: z.string().optional(),
          in_cost_per_million: z.number().optional(),
          out_cost_per_million: z.number().optional(),
          cache_read_cost_per_million: z.number().optional(),
          cache_write_cost_per_million: z.number().optional(),
          audio_cost_per_million: z.number().optional(),
        }),
      }),
    )
    .min(1),
});

function parseCreditsPerUsd(script: string): Decimal {
  const creditsPerUsd = script.match(
    /\bCREDITS_PER_USD\s*=\s*(\d+(?:\.\d+)?)\s*;/,
  )?.[1];

  if (!creditsPerUsd || Number(creditsPerUsd) <= 0) {
    throw new Error(
      "mnn pricing script contained no pay-as-you-go credit rate",
    );
  }

  return new Decimal(creditsPerUsd);
}

function creditsToUsd(credits: number | undefined, creditsPerUsd: Decimal) {
  return credits === undefined
    ? undefined
    : new Decimal(credits).div(creditsPerUsd).toNumber();
}

export const mnnProvider: ProviderDefinition = {
  name: "mnn",
  outputDirectory: "data/providers/mnn/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);
    const creditsPerUsd = parseCreditsPerUsd(
      await fetchText(creditRateUrl, { label: "mnn credit rate error" }),
    );
    progress?.tick(`${creditRateUrl} (${creditsPerUsd} credits per $1)`, true);
    const response = await fetchJson(modelsUrl, {
      schema: responseSchema,
      label: "mnn models API error",
    });
    progress?.tick(`${modelsUrl} (${response.data.length})`, true);
    return response.data.map((model) => {
      const types = Array.isArray(model.type) ? model.type : [model.type];
      const chat = types.includes("chat.completions");
      const images = types.some((type) => type.startsWith("images."));
      const videos = types.includes("videos.generations");
      const speech = types.includes("speech");
      const transcription =
        types.includes("transcriptions") || types.includes("translations");
      const input = filterModalities([
        ...(!transcription ? ["text"] : ["audio"]),
        ...(model.vision || videos || types.includes("images.edits")
          ? ["image"]
          : []),
        ...(model.audio ? ["audio"] : []),
      ]);
      const output = filterModalities(
        images
          ? ["image"]
          : videos
            ? ["video"]
            : speech
              ? ["audio"]
              : chat || transcription
                ? ["text"]
                : undefined,
      );
      return compactObject({
        id: model.id,
        modalities: compactObject({ input, output }),
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: model.reasoning_effort,
          tool_call: model.function_calling,
        }),
        pricing:
          model.pricing.type === "tokens"
            ? compactObject({
                input: creditsToUsd(
                  model.pricing.in_cost_per_million,
                  creditsPerUsd,
                ),
                output: creditsToUsd(
                  model.pricing.out_cost_per_million,
                  creditsPerUsd,
                ),
                cache_read: creditsToUsd(
                  model.pricing.cache_read_cost_per_million,
                  creditsPerUsd,
                ),
                cache_write: creditsToUsd(
                  model.pricing.cache_write_cost_per_million,
                  creditsPerUsd,
                ),
                input_audio: transcription
                  ? creditsToUsd(
                      model.pricing.audio_cost_per_million,
                      creditsPerUsd,
                    )
                  : undefined,
              })
            : undefined,
      });
    });
  },
};
