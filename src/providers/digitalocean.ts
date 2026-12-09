import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const chatTypes = new Set(["reasoning", "chat", "coding"]);

const modalitiesByType: Record<
  string,
  { input: ModelModality[]; output?: ModelModality[] }
> = {
  embedding: { input: ["text"] },
  image: { input: ["text"], output: ["image"] },
  video: { input: ["text"], output: ["video"] },
};

const apiModelSchema = z.object({
  model_id: z.string(),
  name: z.string().nullish(),
  type: z.string(),
  context_window: z.string().nullish(),
  max_output_tokens: z.string().nullish(),
  capabilities: z.array(z.string()).nullish(),
  availability: z.array(z.string()),
  pricing: z
    .object({
      input_price_per_million: z.number().nullish(),
      output_price_per_million: z.number().nullish(),
      cache_read_input_price_per_million: z.number().nullish(),
    })
    .nullish(),
  created_at: z.string().nullish(),
  hugging_face_id: z.string().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function tokenCount(value: string | null | undefined) {
  return value === null || value === undefined
    ? undefined
    : integerGreaterThanZero(Number(value));
}

export const digitaloceanProvider: ProviderDefinition = {
  name: "digitalocean",
  outputDirectory: "data/providers/digitalocean/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.digitalocean.com/v2/gen-ai/models/catalog",
      { schema: responseSchema, label: "DigitalOcean catalog API error" },
    );

    const models = response.data.filter((model) =>
      model.availability.includes("serverless"),
    );

    progress?.tick(
      `api.digitalocean.com/v2/gen-ai/models/catalog (${models.length})`,
      true,
    );

    return models.map((model) => {
      const chat = chatTypes.has(model.type);
      const vision = hasAnyString(model.capabilities, "vision");

      return compactObject({
        id: model.model_id,
        name: model.name ?? model.model_id,
        release_date: timestampFromDateInput(model.created_at),
        open_weights: model.hugging_face_id ? true : undefined,
        features: chat
          ? {
              attachment: vision,
              reasoning: hasAnyString(model.capabilities, "reasoning"),
              tool_call: hasAnyString(model.capabilities, "tool_calling"),
            }
          : undefined,
        pricing: compactObject({
          input: pricePerMillion(model.pricing?.input_price_per_million),
          output: pricePerMillion(model.pricing?.output_price_per_million),
          cache_read: pricePerMillion(
            model.pricing?.cache_read_input_price_per_million,
          ),
        }),
        limit: compactObject({
          context: tokenCount(model.context_window),
          output: tokenCount(model.max_output_tokens),
        }),
        modalities: chat
          ? {
              input: vision
                ? ["text" as const, "image" as const]
                : ["text" as const],
              output: ["text" as const],
            }
          : modalitiesByType[model.type],
      });
    });
  },
};
