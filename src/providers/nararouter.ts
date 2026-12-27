import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const responseSchema = z.object({
  usd_to_idr: z.number().positive(),
  data: z
    .array(
      z.object({
        alias: z.string(),
        display_name: z.string(),
        input_credit_per_1k: z.number().nonnegative(),
        output_credit_per_1k: z.number().nonnegative(),
        cache_read_credit_per_1k: z.number().nonnegative().nullable(),
        supports_vision: z.boolean(),
        supports_audio_input: z.boolean().nullish(),
        supports_video_input: z.boolean().nullish(),
        supports_pdf_input: z.boolean().nullish(),
        supports_image_generation: z.boolean(),
        supports_video_generation: z.boolean(),
        supports_speech_generation: z.boolean(),
        reasoning: z.boolean(),
        max_context_tokens: z.number().nullable(),
      }),
    )
    .min(1),
});

const catalogSchema = z.object({
  data: z.array(
    z.object({
      modelId: z.string(),
      capabilities: z.object({
        toolCalling: z.boolean().nullish(),
        structuredOutput: z.boolean().nullish(),
      }),
      limits: z.object({ maxOutput: z.number().nullish() }),
    }),
  ),
});

async function fetchCatalog() {
  try {
    const { data } = await fetchJson(
      "https://router.bynara.id/api/public/model-catalog",
      { schema: catalogSchema, label: "NaraRouter model catalog API error" },
    );

    return new Map(data.map((model) => [model.modelId, model]));
  } catch {
    return undefined;
  }
}

export const nararouterProvider: ProviderDefinition = {
  name: "nararouter",
  outputDirectory: "data/providers/nararouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);
    const response = await fetchJson("https://router.bynara.id/api/pricing", {
      schema: responseSchema,
      label: "NaraRouter pricing API error",
    });
    progress?.tick(
      `router.bynara.id/api/pricing (${response.data.length})`,
      true,
    );
    const catalog = await fetchCatalog();
    progress?.tick(
      `router.bynara.id/api/public/model-catalog (${catalog?.size ?? 0})`,
      catalog !== undefined,
    );
    const price = (value: number | null) =>
      value === null
        ? undefined
        : new Decimal(value).mul(1000).div(response.usd_to_idr).toNumber();
    return response.data.map((model) => {
      const details = catalog?.get(model.alias);
      const input: ModelModality[] = [
        "text",
        ...(model.supports_vision ? (["image"] as const) : []),
        ...(model.supports_audio_input ? (["audio"] as const) : []),
        ...(model.supports_video_input ? (["video"] as const) : []),
        ...(model.supports_pdf_input ? (["file"] as const) : []),
      ];
      const output: ModelModality[] = model.supports_video_generation
        ? ["video"]
        : model.supports_image_generation
          ? ["image"]
          : model.supports_speech_generation
            ? ["audio"]
            : ["text"];
      return compactObject({
        id: model.alias,
        name: model.display_name,
        features: compactObject({
          attachment: input.length > 1,
          reasoning: model.reasoning || undefined,
          tool_call: details?.capabilities.toolCalling || undefined,
          structured_output:
            details?.capabilities.structuredOutput || undefined,
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.max_context_tokens),
          output: integerGreaterThanZero(details?.limits.maxOutput),
        }),
        modalities: { input, output },
        pricing: output.includes("text")
          ? compactObject({
              input: price(model.input_credit_per_1k),
              output: price(model.output_credit_per_1k),
              cache_read: price(model.cache_read_credit_per_1k || null),
            })
          : undefined,
      });
    });
  },
};
