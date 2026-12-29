import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import { convertCurrencyAmount } from "../lib/pricing.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const creditRateUrl = "https://docs.electronhub.ai/billing/pay-as-you-go.md";

const pricingSchema = z.object({
  type: z.string(),
  plan: z.string().optional(),
  input: z.number().optional(),
  output: z.number().optional(),
  cache_read: z.number().optional(),
  cache_write_5m: z.number().optional(),
});

const responseSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        description: z.string(),
        context_length: z.number().nullish(),
        max_input_tokens: z.number().nullish(),
        endpoints: z.array(z.string()),
        metadata: z
          .object({
            vision: z.boolean(),
            function_call: z.boolean(),
            reasoning: z.boolean(),
          })
          .optional(),
        parameters: z.record(z.string(), z.unknown()).optional(),
        pricing: pricingSchema,
      }),
    )
    .min(1),
});

function parseUsdPerCredit(markdown: string): Decimal {
  const creditsPerUsd = markdown.match(
    /`?\\?\$1`? USD = (\d+(?:\.\d+)?) credits?\b/,
  )?.[1];

  if (!creditsPerUsd || Number(creditsPerUsd) <= 0) {
    throw new Error("ElectronHub docs contained no pay-as-you-go credit rate");
  }

  return new Decimal(1).div(creditsPerUsd);
}

function buildPricing(
  id: string,
  pricing: z.infer<typeof pricingSchema>,
  usdPerCredit: Decimal,
): ModelRecord["pricing"] {
  if (id.endsWith(":free")) {
    return { input: 0, output: 0 };
  }

  if (pricing.type !== "per_million_tokens" || pricing.plan) {
    return undefined;
  }

  return compactObject({
    input: convertCurrencyAmount(pricing.input, usdPerCredit),
    output: convertCurrencyAmount(pricing.output, usdPerCredit),
    cache_read: convertCurrencyAmount(pricing.cache_read, usdPerCredit),
    cache_write: convertCurrencyAmount(pricing.cache_write_5m, usdPerCredit),
  });
}

export const electronhubProvider: ProviderDefinition = {
  name: "electronhub",
  outputDirectory: "data/providers/electronhub/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);
    const response = await fetchJson("https://api.electronhub.ai/v1/models", {
      schema: responseSchema,
      label: "electronhub models API error",
    });
    progress?.tick(
      `https://api.electronhub.ai/v1/models (${response.data.length})`,
      true,
    );
    const usdPerCredit = parseUsdPerCredit(
      await fetchText(creditRateUrl, {
        label: "electronhub credit rate docs error",
      }),
    );
    progress?.tick(`${creditRateUrl} ($${usdPerCredit} per credit)`, true);
    return response.data.map((model) => {
      const endpoints = model.endpoints;
      const chat = endpoints.includes("/v1/chat/completions");
      const tokenLimited =
        chat ||
        endpoints.includes("/v1/embeddings") ||
        endpoints.includes("/v1/decisions");
      const image = endpoints.includes("/v1/images/generations");
      const speech = endpoints.includes("/v1/audio/speech");
      const transcription = endpoints.includes("/v1/audio/transcriptions");
      const input = filterModalities([
        ...(!transcription ? ["text"] : ["audio"]),
        ...(model.metadata?.vision || endpoints.includes("/v1/images/edits")
          ? ["image"]
          : []),
      ]);
      const output = filterModalities(
        image
          ? ["image"]
          : speech
            ? ["audio"]
            : chat || transcription
              ? ["text"]
              : undefined,
      );
      return compactObject({
        id: model.id,
        name: model.name,
        limit: compactObject({
          context: tokenLimited
            ? integerGreaterThanZero(model.context_length)
            : undefined,
          input: tokenLimited
            ? integerGreaterThanZero(model.max_input_tokens)
            : undefined,
        }),
        modalities: compactObject({ input, output }),
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: model.metadata?.reasoning,
          tool_call: model.metadata?.function_call,
          structured_output:
            chat &&
            /json (?:mode|schema)|structured outputs?/i.test(model.description)
              ? true
              : undefined,
          temperature:
            model.parameters && "temperature" in model.parameters
              ? true
              : undefined,
        }),
        pricing: buildPricing(model.id, model.pricing, usdPerCredit),
      });
    });
  },
};
