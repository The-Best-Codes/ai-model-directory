import { z } from "zod";

import { parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  capabilities: z.object({
    vision: z.boolean().nullish(),
    tools: z.boolean().nullish(),
    reasoning: z.boolean().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

function parsePricing(markdown: string, modelName: string) {
  const section = markdown
    .split(/^#+ /m)
    .find((part) => part.split("\n", 1)[0]?.trim() === modelName);

  if (!section?.includes("USD per 1M tokens")) {
    throw new Error(`Rayline USD token rates not found for ${modelName}`);
  }

  const price = (label: string) => {
    const value = section.match(
      new RegExp(`^- \\*\\*${label}\\*\\*: (\\$[\\d.,]+)\\s*$`, "m"),
    )?.[1];
    const parsed = value ? parseScaledNumber(value) : undefined;

    if (parsed === undefined) {
      throw new Error(`Rayline ${label} rate not found for ${modelName}`);
    }

    return parsed;
  };

  return {
    input: price("Input"),
    output: price("Output"),
    cache_read: price("Cache read"),
    cache_write: price("Cache write"),
  };
}

export const raylineProvider: ProviderDefinition = {
  name: "rayline",
  outputDirectory: "data/providers/rayline/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.rayline.ai/v1/models", {
      schema: responseSchema,
      label: "Rayline API error",
    });

    progress?.tick(`api.rayline.ai/v1/models (${response.data.length})`, true);

    const pricingMarkdown = await fetchText("https://rayline.ai/pricing.md", {
      label: "Rayline pricing error",
    });

    progress?.tick("rayline.ai/pricing.md", true);

    return response.data.map((model) => {
      const capabilities = model.capabilities;

      return compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
        features: compactObject({
          attachment: capabilities.vision ?? undefined,
          reasoning: capabilities.reasoning ?? undefined,
          tool_call: capabilities.tools ?? undefined,
        }),
        pricing: parsePricing(pricingMarkdown, model.display_name ?? model.id),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: {
          input: capabilities.vision
            ? ["text" as const, "image" as const]
            : ["text" as const],
          output: ["text" as const],
        },
      });
    });
  },
};
