import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  type: z.enum(["chat", "image", "stt", "tts", "embedding"]),
  available: z.boolean(),
  test: z.boolean().nullish(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  supports_tools: z.boolean().nullish(),
  pricing_usd: z
    .object({
      currency: z.literal("USD"),
      input: z.number().nullish(),
      output: z.number().nullish(),
      cache_read: z.number().nullish(),
      price: z.number().nullish(),
      unit: z.string().nullish(),
      tokens: z
        .object({
          text_input: z.number(),
          image_output: z.number(),
          unit: z.literal("per 1M tokens"),
        })
        .nullish(),
    })
    .nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

const modalitiesByType: Record<
  ApiModel["type"],
  { input?: ModelModality[]; output?: ModelModality[] }
> = {
  chat: { output: ["text"] },
  image: { input: ["text"], output: ["image"] },
  stt: { input: ["audio"], output: ["text"] },
  tts: { input: ["text"], output: ["audio"] },
  embedding: { input: ["text"] },
};

const cliOnlyModelIds = new Set(["sparrow/free"]);

function tokenPricing(model: ApiModel) {
  const pricing = model.pricing_usd;

  if (!pricing) {
    return undefined;
  }

  if (model.type === "embedding") {
    return pricing.unit === "per 1M tokens"
      ? compactObject({ input: nonNegativeNumber(pricing.price) })
      : undefined;
  }

  if (pricing.tokens) {
    return compactObject({
      input: nonNegativeNumber(pricing.tokens.text_input),
      output: nonNegativeNumber(pricing.tokens.image_output),
    });
  }

  return compactObject({
    input: nonNegativeNumber(pricing.input),
    output: nonNegativeNumber(pricing.output),
    cache_read: nonNegativeNumber(pricing.cache_read),
  });
}

function outputLimit(model: ApiModel) {
  const output = integerGreaterThanZero(model.max_output_tokens);
  const context = integerGreaterThanZero(model.context_length);

  return output !== undefined &&
    context !== undefined &&
    new Decimal(context).times(0.9).floor().lte(output)
    ? undefined
    : output;
}

export const sparrowcodesProvider: ProviderDefinition = {
  name: "sparrowcodes",
  outputDirectory: "data/providers/sparrowcodes/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.sparrowcodes.com/v1/models?type=all",
      {
        schema: responseSchema,
        label: "SparrowCodes API error",
      },
    );

    const models = response.data.filter(
      (model) =>
        model.available &&
        model.test !== true &&
        !cliOnlyModelIds.has(model.id),
    );

    progress?.tick(`api.sparrowcodes.com/v1/models (${models.length})`, true);

    return models.map((model) =>
      compactObject({
        id: model.id,
        name: model.name ?? model.id,
        features: compactObject({
          attachment: hasAttachmentSource(model.input_modalities),
          tool_call: model.supports_tools ?? undefined,
        }),
        pricing: tokenPricing(model),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: outputLimit(model),
        }),
        modalities: compactObject({
          input:
            filterModalities(model.input_modalities) ??
            modalitiesByType[model.type].input,
          output: modalitiesByType[model.type].output,
        }),
      }),
    );
  },
};
