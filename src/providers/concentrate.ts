import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const unitPriceSchema = z
  .object({
    price: z.object({ USD: z.number().optional() }),
    units: z.number().positive(),
  })
  .nullish();

const pricingEntrySchema = z.object({
  condition: z.record(z.string(), z.unknown()).nullish(),
  tokens: z
    .object({
      input: unitPriceSchema,
      output: unitPriceSchema,
      cache: z
        .object({
          read: unitPriceSchema,
          write: z
            .object({ ephemeral_5m_input_tokens: unitPriceSchema })
            .nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

const supportedSchema = z.object({ supported: z.boolean() }).nullish();

const providerSchema = z.object({
  pricing: z.array(pricingEntrySchema),
  context_window: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  supports: z
    .object({
      temperature: z.boolean().nullish(),
      tools: z.object({ function_calling: z.boolean().nullish() }).nullish(),
    })
    .nullish(),
});

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
  created: z.number().nullish(),
  author: z.object({ slug: z.string() }),
  max_input_tokens: z.number().nullish(),
  max_tokens: z.number().nullish(),
  providers: z.record(z.string(), providerSchema),
  capabilities: z.object({
    image_input: supportedSchema,
    pdf_input: supportedSchema,
    structured_outputs: supportedSchema,
    thinking: supportedSchema,
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;
type UnitPrice = z.infer<typeof unitPriceSchema>;

function perMillion(value: UnitPrice) {
  const usd = value?.price.USD;

  if (!value || usd === undefined) {
    return undefined;
  }

  return nonNegativeNumber(
    new Decimal(usd).mul(1_000_000).div(value.units).toNumber(),
  );
}

function primaryProvider(model: ApiModel) {
  return (
    model.providers[model.author.slug] ?? Object.values(model.providers)[0]
  );
}

export const concentrateProvider: ProviderDefinition = {
  name: "concentrate",
  outputDirectory: "data/providers/concentrate/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.concentrate.ai/v1/models", {
      schema: responseSchema,
      label: "Concentrate API error",
    });

    progress?.tick(
      `api.concentrate.ai/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const provider = primaryProvider(model);
      const tokens = provider?.pricing.find(
        (entry) =>
          !entry.condition || Object.keys(entry.condition).length === 0,
      )?.tokens;
      const capabilities = model.capabilities;
      const input: ModelModality[] = [
        "text",
        ...(capabilities.image_input?.supported ? (["image"] as const) : []),
        ...(capabilities.pdf_input?.supported ? (["file"] as const) : []),
      ];

      return compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: compactObject({
          attachment: input.length > 1,
          reasoning: capabilities.thinking?.supported,
          tool_call: provider?.supports?.tools?.function_calling ?? undefined,
          structured_output: capabilities.structured_outputs?.supported,
          temperature: provider?.supports?.temperature ?? undefined,
        }),
        pricing: tokens
          ? compactObject({
              input: perMillion(tokens.input),
              output: perMillion(tokens.output),
              cache_read: perMillion(tokens.cache?.read),
              cache_write: perMillion(
                tokens.cache?.write?.ephemeral_5m_input_tokens,
              ),
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(
            provider?.context_window ?? model.max_input_tokens,
          ),
          output: integerGreaterThanZero(
            provider?.max_output_tokens ?? model.max_tokens,
          ),
        }),
        modalities: { input, output: ["text" as const] },
      });
    });
  },
};
