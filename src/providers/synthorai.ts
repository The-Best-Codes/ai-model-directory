import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromDateInput,
} from "../lib/model.ts";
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
  text_output_per_m: z.number().nullish(),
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

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const audioPricesSchema = z.object({
  data: z
    .array(
      z.object({
        model: z.string(),
        audio_input_per_m: z.number().nullish(),
        audio_output_per_m: z.number().nullish(),
      }),
    )
    .min(1),
});

const modelDetailsSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  facts: z
    .object({
      releaseDate: z.string().nullish(),
      knowledgeCutoff: z.string().nullish(),
      contextWindow: z.number().nullish(),
      maxOutputTokens: z.number().nullish(),
      features: z.array(z.string()).nullish(),
      modalities: z
        .object({
          in: z.array(z.string()).nullish(),
          out: z.array(z.string()).nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

const modelDetailsResponseSchema = z.object({
  models: z.array(modelDetailsSchema),
});

type ApiModel = z.infer<typeof apiModelSchema>;
type AudioPrices = z.infer<typeof audioPricesSchema>["data"][number];

function discountedPrice(value: number | null | undefined, multiplier: number) {
  return value === null || value === undefined || value <= 0
    ? undefined
    : new Decimal(value).mul(multiplier).toNumber();
}

function isBilledPerCharacter(model: ApiModel) {
  return hasAnyString(model.capabilities, "speech");
}

function parsePricing(model: ApiModel, audioPrices: AudioPrices | undefined) {
  const channel = model.channels[0];

  if (!channel || isBilledPerCharacter(model)) {
    return undefined;
  }

  const inputMultiplier = model.discount_input_multiplier;
  const outputMultiplier = model.discount_output_multiplier;

  return compactObject({
    input: discountedPrice(channel.input_per_million_tokens, inputMultiplier),
    output: discountedPrice(
      channel.text_output_per_m ?? channel.output_per_million_tokens,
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
    input_audio: discountedPrice(
      audioPrices?.audio_input_per_m,
      inputMultiplier,
    ),
    output_audio: discountedPrice(
      audioPrices?.audio_output_per_m,
      outputMultiplier,
    ),
  });
}

function parseLimit(
  model: ApiModel,
  contextWindow: number | null | undefined,
  maxOutputTokens: number | null | undefined,
) {
  if (isBilledPerCharacter(model)) {
    return undefined;
  }

  const gatewayInput = integerGreaterThanZero(model.max_input_tokens);
  const vendorContext = integerGreaterThanZero(contextWindow);
  const inputIsBelowContext =
    gatewayInput !== undefined &&
    vendorContext !== undefined &&
    gatewayInput < vendorContext;

  return compactObject({
    context: inputIsBelowContext
      ? vendorContext
      : (gatewayInput ?? vendorContext),
    input: inputIsBelowContext ? gatewayInput : undefined,
    output:
      integerGreaterThanZero(model.max_output_tokens) ??
      integerGreaterThanZero(maxOutputTokens),
  });
}

async function fetchModelDetails() {
  const response = await fetchJson("https://synthorai.io/compare/data.json", {
    schema: modelDetailsResponseSchema,
    label: "Synthorai model details error",
  });

  return new Map(response.models.map((model) => [model.id, model]));
}

export const synthoraiProvider: ProviderDefinition = {
  name: "synthorai",
  outputDirectory: "data/providers/synthorai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const [response, audioPrices, details] = await Promise.all([
      fetchJson("https://synthorai.io/api/models", {
        schema: responseSchema,
        label: "Synthorai API error",
      }),
      fetchJson("https://synthorai.io/api/pricing", {
        schema: audioPricesSchema,
        label: "Synthorai pricing API error",
      }),
      fetchModelDetails(),
    ]);
    const audioPricesById = new Map(
      audioPrices.data.map((entry) => [entry.model, entry]),
    );

    progress?.tick(`synthorai.io/api/models (${response.data.length})`, true);
    progress?.tick(
      `synthorai.io/api/pricing (${audioPrices.data.length})`,
      true,
    );
    progress?.tick(
      `synthorai.io/compare/data.json (${details.size})`,
      details.size > 0,
    );

    return response.data.map((model) => {
      const chat = model.category === "chat";
      const detail = details.get(model.alias);
      const facts = detail?.facts;
      const capabilities = [...model.capabilities, ...(facts?.features ?? [])];
      const inputModalities = model.input_modalities ?? facts?.modalities?.in;
      const displayName =
        model.display_name === model.alias ? undefined : model.display_name;

      return compactObject({
        id: model.alias,
        name: displayName ?? detail?.name ?? model.alias,
        release_date: timestampFromDateInput(facts?.releaseDate),
        knowledge_cutoff: timestampFromDateInput(facts?.knowledgeCutoff),
        features: compactObject({
          attachment: hasAttachmentSource(inputModalities),
          reasoning: hasAnyString(capabilities, "reasoning") || undefined,
          tool_call: hasAnyString(capabilities, "tools") || undefined,
          structured_output: chat
            ? (model.supports_structured_output ?? undefined)
            : undefined,
        }),
        pricing: parsePricing(model, audioPricesById.get(model.alias)),
        limit: parseLimit(model, facts?.contextWindow, facts?.maxOutputTokens),
        modalities: compactObject({
          input: filterModalities(inputModalities),
          output:
            filterModalities(facts?.modalities?.out) ??
            (chat ? ["text" as const] : undefined),
        }),
      });
    });
  },
};
