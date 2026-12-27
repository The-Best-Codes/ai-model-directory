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

const conditionSchema = z
  .object({
    date_gte: z.number().optional(),
    description: z.string().optional(),
    schedule: z
      .object({
        utc_hours: z.array(z.tuple([z.number(), z.number()])),
        weekdays: z.array(z.number()).optional(),
      })
      .optional(),
  })
  .catchall(z.unknown());

const pricingEntrySchema = z.object({
  condition: conditionSchema.nullish(),
  tokens: z
    .object({
      input: unitPriceSchema,
      output: unitPriceSchema,
      reasoning: unitPriceSchema,
      cache: z
        .object({
          read: unitPriceSchema,
          write: z
            .object({
              cache_write_tokens: unitPriceSchema,
              ephemeral_5m_input_tokens: unitPriceSchema,
            })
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
      endpoint: z.object({ chat: z.boolean().nullish() }).nullish(),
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

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;
type PricingEntry = z.infer<typeof pricingEntrySchema>;
type UnitPrice = z.infer<typeof unitPriceSchema>;

const standardConditionKeys = new Set(["date_gte", "description", "schedule"]);
const hoursPerWeek = 24 * 7;
const outputPlaceholderShare = 0.9;

function coversMostOfWeek(
  schedule: NonNullable<z.infer<typeof conditionSchema>["schedule"]>,
) {
  const hoursPerDay = schedule.utc_hours.reduce(
    (total, [start, end]) => total + end - start,
    0,
  );

  return hoursPerDay * (schedule.weekdays?.length ?? 7) > hoursPerWeek / 2;
}

function isStandardPrice({ condition }: PricingEntry) {
  return (
    !condition ||
    (Object.keys(condition).every((key) => standardConditionKeys.has(key)) &&
      (condition.date_gte ?? 0) <= Date.now() &&
      (!condition.schedule || coversMostOfWeek(condition.schedule)))
  );
}

function standardPricePriority({ condition }: PricingEntry) {
  if (condition?.schedule) {
    return 2;
  }

  return condition?.description ? 0 : 1;
}

function standardTokens(pricing: readonly PricingEntry[] | undefined) {
  return pricing
    ?.filter(isStandardPrice)
    .sort(
      (a, b) =>
        (b.condition?.date_gte ?? 0) - (a.condition?.date_gte ?? 0) ||
        standardPricePriority(b) - standardPricePriority(a),
    )[0]?.tokens;
}

function outputLimit(
  output: number | null | undefined,
  context: number | null | undefined,
) {
  return output &&
    context &&
    new Decimal(output).gte(new Decimal(context).mul(outputPlaceholderShare))
    ? undefined
    : integerGreaterThanZero(output);
}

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
      const tokens = standardTokens(provider?.pricing);
      const generatesText = provider?.supports?.endpoint?.chat !== false;
      const context = provider?.context_window ?? model.max_input_tokens;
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
              output: generatesText ? perMillion(tokens.output) : undefined,
              reasoning: perMillion(tokens.reasoning),
              cache_read: perMillion(tokens.cache?.read),
              cache_write: perMillion(
                tokens.cache?.write?.ephemeral_5m_input_tokens ??
                  tokens.cache?.write?.cache_write_tokens,
              ),
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(context),
          output: outputLimit(
            provider?.max_output_tokens ?? model.max_tokens,
            context,
          ),
        }),
        modalities: compactObject({
          input,
          output: generatesText ? ["text" as const] : undefined,
        }),
      });
    });
  },
};
