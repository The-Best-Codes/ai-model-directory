import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const channelSchema = z.object({
  input_per_million_tokens: z.number().nullish(),
  output_per_million_tokens: z.number().nullish(),
  cache_read_input_per_million_tokens: z.number().nullish(),
  cache_write_input_per_million_tokens: z.number().nullish(),
  per_call_price: z.number().nullish(),
});

const apiModelSchema = z.object({
  alias: z.string(),
  display_name: z.string().nullish(),
  category: z.string(),
  capabilities: z.array(z.string()),
  input_modalities: z.array(z.string()).nullish(),
  supports_structured_output: z.boolean().nullish(),
  max_input_tokens: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  channels: z.array(channelSchema),
  discount_input_multiplier: z.number(),
  discount_output_multiplier: z.number(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function discountedPrice(value: number | null | undefined, multiplier: number) {
  return value === null || value === undefined || value < 0
    ? undefined
    : new Decimal(value).mul(multiplier).toNumber();
}

export const synthoraiProvider: ProviderDefinition = {
  name: "synthorai",
  outputDirectory: "data/providers/synthorai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://synthorai.io/api/models", {
      schema: responseSchema,
      label: "Synthorai API error",
    });

    progress?.tick(`synthorai.io/api/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const chat = model.category === "chat";
      const channel = model.channels[0];
      const inputMultiplier = model.discount_input_multiplier;
      const outputMultiplier = model.discount_output_multiplier;

      return compactObject({
        id: model.alias,
        name: model.display_name ?? model.alias,
        features: chat
          ? {
              attachment: hasAttachmentSource(model.input_modalities) ?? false,
              reasoning: hasAnyString(model.capabilities, "reasoning"),
              tool_call: hasAnyString(model.capabilities, "tools"),
              structured_output: model.supports_structured_output ?? false,
            }
          : undefined,
        pricing:
          chat && channel
            ? compactObject({
                input: discountedPrice(
                  channel.input_per_million_tokens,
                  inputMultiplier,
                ),
                output: discountedPrice(
                  channel.output_per_million_tokens,
                  outputMultiplier,
                ),
                cache_read: discountedPrice(
                  channel.cache_read_input_per_million_tokens,
                  inputMultiplier,
                ),
                cache_write: discountedPrice(
                  channel.cache_write_input_per_million_tokens,
                  inputMultiplier,
                ),
              })
            : undefined,
        limit: compactObject({
          input: integerGreaterThanZero(model.max_input_tokens),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: chat
          ? compactObject({
              input: filterModalities(model.input_modalities),
              output: ["text" as const],
            })
          : undefined,
      });
    });
  },
};
