import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const tokenUnit = "USD per 1M tokens";

const apiModelSchema = z.object({
  id: z.string(),
  type: z.string(),
  canonical: z.string(),
  pricing: z
    .object({
      unit: z.string(),
      input: z.number().nullish(),
      output: z.number().nullish(),
      cached_input: z.number().nullish(),
      price: z.number().nullish(),
    })
    .optional(),
  context_length: z.number().nullish(),
  capabilities: z
    .object({
      tools: z.boolean().nullish(),
      json_mode: z.boolean().nullish(),
      vision: z.boolean().nullish(),
      reasoning: z.boolean().nullish(),
    })
    .nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

function modalitiesFor(
  model: ApiModel,
): { input: ModelModality[]; output?: ModelModality[] } | undefined {
  switch (model.type) {
    case "chat":
      return {
        input: model.capabilities?.vision ? ["text", "image"] : ["text"],
        output: ["text"],
      };
    case "embedding":
    case "rerank":
      return { input: ["text"] };
    case "tts":
      return { input: ["text"], output: ["audio"] };
    case "stt":
      return { input: ["audio"], output: ["text"] };
    default:
      return undefined;
  }
}

function pricingFor(model: ApiModel) {
  const pricing = model.pricing;

  if (!pricing || pricing.unit !== tokenUnit) {
    return undefined;
  }

  return compactObject({
    input: nonNegativeNumber(pricing.input ?? pricing.price),
    output: nonNegativeNumber(pricing.output),
    cache_read: nonNegativeNumber(pricing.cached_input),
  });
}

function parseDisplayNames(html: string): Map<string, string> {
  const names = new Map(
    [
      ...html.matchAll(
        /<td[^>]*><a href="\/models\/([^"]+)"[^>]*>([^<&]+)<\/a>/g,
      ),
    ].map((match) => [match[1]!, match[2]!.trim()]),
  );

  if (names.size === 0) {
    throw new Error("Inference APIs pricing page has no model names");
  }

  return names;
}

export const inferenceapisProvider: ProviderDefinition = {
  name: "inferenceapis",
  outputDirectory: "data/providers/inferenceapis/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(
      "https://api.inferenceapis.com/v1/models",
      {
        schema: responseSchema,
        label: "Inference APIs error",
      },
    );

    const models = response.data.filter(
      (model) => model.id === model.canonical,
    );

    progress?.tick(`api.inferenceapis.com/v1/models (${models.length})`, true);

    const displayNames = parseDisplayNames(
      await fetchText("https://inferenceapis.com/pricing", {
        label: "Inference APIs pricing page error",
      }),
    );

    progress?.tick(`inferenceapis.com/pricing (${displayNames.size})`, true);

    return models.map((model) => {
      const modalities = modalitiesFor(model);
      const capabilities = model.capabilities;

      return compactObject({
        id: model.id,
        name: displayNames.get(model.id) ?? model.id,
        features:
          model.type === "chat"
            ? compactObject({
                attachment: capabilities?.vision ?? undefined,
                reasoning: capabilities?.reasoning ?? undefined,
                tool_call: capabilities?.tools ?? undefined,
                structured_output: capabilities?.json_mode ?? undefined,
              })
            : undefined,
        pricing: pricingFor(model),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
        }),
        modalities,
      });
    });
  },
};
