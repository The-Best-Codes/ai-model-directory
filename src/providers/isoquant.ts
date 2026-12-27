import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const nanoDollarsPerMillionTokensToDollars = new Decimal(1_000);

const priceSchema = z.string().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  max_model_len: z.number().nullish(),
  isoquant: z.object({
    name: z.string().nullish(),
    context_length: z.number().nullish(),
    hugging_face_id: z.string().nullish(),
    output_limit: z.object({ max_tokens: z.number().nullish() }).nullish(),
    reasoning: z.object({ efforts: z.array(z.string()) }).nullish(),
    pricing: z.object({
      input_nano_usd_per_token: priceSchema,
      output_nano_usd_per_token: priceSchema,
      cached_input_nano_usd_per_token: priceSchema,
    }),
    apis: z.object({
      chat_completions: z.object({
        input_modalities: z.array(z.string()).nullish(),
        output_modalities: z.array(z.string()).nullish(),
        tools: z.boolean().nullish(),
        structured_outputs: z.array(z.string()).nullish(),
        supported_parameters: z.record(z.string(), z.unknown()).nullish(),
      }),
    }),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

function pricePerMillionTokens(nanoDollarsPerToken: string | null | undefined) {
  if (
    nanoDollarsPerToken === null ||
    nanoDollarsPerToken === undefined ||
    nanoDollarsPerToken.trim() === ""
  ) {
    return undefined;
  }

  const price = new Decimal(nanoDollarsPerToken).div(
    nanoDollarsPerMillionTokensToDollars,
  );

  return price.isFinite() && price.gte(0) ? price.toNumber() : undefined;
}

export const isoquantProvider: ProviderDefinition = {
  name: "isoquant",
  outputDirectory: "data/providers/isoquant/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.isoquant.ai/v1/models", {
      schema: responseSchema,
      label: "Isoquant API error",
    });

    progress?.tick(`api.isoquant.ai/v1/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const details = model.isoquant;
      const chat = details.apis.chat_completions;

      return compactObject({
        id: model.id,
        name: details.name ?? model.id,
        open_weights: details.hugging_face_id ? true : undefined,
        features: compactObject({
          attachment: hasAttachmentSource(chat.input_modalities),
          reasoning: details.reasoning ? true : undefined,
          tool_call: chat.tools ?? undefined,
          structured_output: chat.structured_outputs
            ? chat.structured_outputs.includes("json_schema")
            : undefined,
          temperature:
            chat.supported_parameters?.temperature !== undefined || undefined,
        }),
        pricing: compactObject({
          input: pricePerMillionTokens(
            details.pricing.input_nano_usd_per_token,
          ),
          output: pricePerMillionTokens(
            details.pricing.output_nano_usd_per_token,
          ),
          cache_read: pricePerMillionTokens(
            details.pricing.cached_input_nano_usd_per_token,
          ),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(
            details.context_length ?? model.max_model_len,
          ),
          output: integerGreaterThanZero(details.output_limit?.max_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(chat.input_modalities),
          output: filterModalities(chat.output_modalities),
        }),
      });
    });
  },
};
