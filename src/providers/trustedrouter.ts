import Decimal from "decimal.js";
import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const tokenPricingSchema = z.object({
  prompt: z.string().optional(),
  completion: z.string().optional(),
  input_cache_read: z.string().optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  context_length: z.number().nullable(),
  architecture: z.object({
    input_modalities: z.array(z.string()),
    output_modalities: z.array(z.string()),
  }),
  pricing: tokenPricingSchema.extend({
    prompt_max: z.string().optional(),
    completion_max: z.string().optional(),
  }),
  top_provider: z.object({
    context_length: z.number().nullable(),
    max_completion_tokens: z.number().nullable(),
  }),
  supported_parameters: z.array(z.string()).nullable().optional(),
  reasoning: z.object({}).passthrough().nullable().optional(),
  trustedrouter: z.object({
    open_weights: z.boolean(),
    prepaid_available: z.boolean(),
    byok_available: z.boolean(),
    endpoints: z.array(z.object({ usage_type: z.string() })).nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const routesSchema = z.object({
  data: z.array(
    z.object({ usage_type: z.string(), pricing: tokenPricingSchema }),
  ),
});

type ApiModel = z.infer<typeof apiModelSchema>;
type TokenPricing = z.infer<typeof tokenPricingSchema>;

const schemaModalities = new Map([
  ["speech", "audio"],
  ["transcription", "text"],
]);

function outputsText(model: ApiModel): boolean {
  return model.architecture.output_modalities.includes("text");
}

function isPrepaid(route: { usage_type: string }): boolean {
  return route.usage_type === "Credits";
}

function combinedPrice(pricing: TokenPricing): Decimal {
  return new Decimal(pricing.prompt ?? 0).plus(pricing.completion ?? 0);
}

function hasFixedTokenPrice(model: ApiModel): boolean {
  const { pricing, trustedrouter } = model;
  const variesByRoutedModel =
    pricing.prompt_max !== undefined || pricing.completion_max !== undefined;

  return (
    trustedrouter.prepaid_available &&
    !variesByRoutedModel &&
    (outputsText(model) || combinedPrice(pricing).gt(0))
  );
}

async function fetchTokenPricing(
  model: ApiModel,
): Promise<TokenPricing | undefined> {
  if (!hasFixedTokenPrice(model)) {
    return undefined;
  }

  const prepaidRoutes = model.trustedrouter.endpoints?.filter(isPrepaid) ?? [];

  if (prepaidRoutes.length < 2) {
    return model.pricing;
  }

  const response = await fetchJson(
    `https://api.trustedrouter.com/v1/models/${model.id}/endpoints`,
    {
      schema: routesSchema,
      label: `TrustedRouter routes API error for ${model.id}`,
    },
  );
  const [cheapest] = response.data
    .filter(isPrepaid)
    .map((route) => route.pricing)
    .filter(
      (pricing) =>
        pricing.prompt !== undefined && pricing.completion !== undefined,
    )
    .sort((left, right) => combinedPrice(left).cmp(combinedPrice(right)));

  if (!cheapest) {
    throw new Error(`TrustedRouter returned no route prices for ${model.id}`);
  }

  return cheapest;
}

function statedOutputLimit(
  maxOutput: number | null,
  context: number | undefined,
): number | undefined {
  const output = integerGreaterThanZero(maxOutput);
  const placeholders =
    context === undefined
      ? []
      : [context, new Decimal(context).mul(0.9).floor().toNumber()];

  return output !== undefined && placeholders.includes(output)
    ? undefined
    : output;
}

export const trustedrouterProvider: ProviderDefinition = {
  name: "trustedrouter",
  outputDirectory: "data/providers/trustedrouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(
      "https://api.trustedrouter.com/v1/models?include=endpoints",
      {
        schema: responseSchema,
        label: "TrustedRouter API error",
      },
    );

    progress?.tick(
      `api.trustedrouter.com/v1/models (${response.data.length})`,
      true,
    );

    const models = response.data.filter(
      ({ trustedrouter }) =>
        trustedrouter.prepaid_available || trustedrouter.byok_available,
    );
    const prices = await mapWithConcurrency(models, 6, fetchTokenPricing);

    progress?.tick("api.trustedrouter.com/v1/models/*/endpoints", true);

    return models.map((model, index) => {
      const input = filterModalities(model.architecture.input_modalities);
      const output = filterModalities(
        model.architecture.output_modalities.map(
          (modality) => schemaModalities.get(modality) ?? modality,
        ),
      );
      const pricing = prices[index];
      const context = integerGreaterThanZero(
        model.context_length ?? model.top_provider.context_length,
      );
      const declares = (...names: string[]) =>
        hasAnyString(model.supported_parameters, ...names) || undefined;

      return compactObject({
        id: model.id,
        name: model.name.replace(/[\t\r\n]/g, ""),
        open_weights: model.trustedrouter.open_weights,
        features: compactObject({
          attachment: hasAttachmentSource(model.architecture.input_modalities),
          reasoning:
            model.reasoning != null ||
            declares("reasoning", "reasoning_effort", "include_reasoning"),
          tool_call: declares("tools", "tool_choice"),
          structured_output: outputsText(model)
            ? declares("structured_outputs", "response_format")
            : undefined,
          temperature: declares("temperature"),
        }),
        pricing: compactObject({
          input: pricePerMillion(pricing?.prompt),
          output: pricePerMillion(pricing?.completion),
          cache_read: pricePerMillion(pricing?.input_cache_read),
        }),
        limit: compactObject({
          context,
          output: statedOutputLimit(
            model.top_provider.max_completion_tokens,
            context,
          ),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
