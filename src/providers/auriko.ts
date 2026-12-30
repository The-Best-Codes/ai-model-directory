import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import { filterModalities, hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const placeholderOutputShare = new Decimal("0.9");

const priceVariantSchema = z.object({
  role: z.string(),
  price: z.number().nullish(),
  constraints: z.record(z.string(), z.unknown()).nullish(),
});

const tierSchema = z.object({
  name: z.string(),
  input_price: z.number().nullish(),
  output_price: z.number().nullish(),
  cache_read_price: z.number().nullish(),
  cache_write_price: z.number().nullish(),
  price_variants: z.array(priceVariantSchema).nullish(),
});

const providerSchema = z.object({
  context_window: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  capabilities: z.object({
    supports_structured_output: z.boolean().nullish(),
    supports_tools: z.boolean().nullish(),
    supports_vision: z.boolean().nullish(),
    supports_reasoning: z.boolean().nullish(),
  }),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  tiers: z.array(tierSchema),
  shutdown_at: z.string().nullish(),
});

const apiModelSchema = z.object({
  display_name: z.string().nullish(),
  providers: z.array(providerSchema),
  supported_parameters: z.array(z.string()).nullish(),
});

const responseSchema = z.object({
  models: z.record(z.string(), apiModelSchema),
});

type Route = z.infer<typeof providerSchema>;
type Tier = z.infer<typeof tierSchema>;
type Capability = keyof Route["capabilities"];

function isServed(route: Route): boolean {
  return !route.shutdown_at || Date.parse(route.shutdown_at) > Date.now();
}

function combinedPrice(tier: Tier): Decimal {
  return new Decimal(tier.input_price ?? Infinity).plus(
    tier.output_price ?? Infinity,
  );
}

function cheapestStandardTier(routes: readonly Route[]): Tier | undefined {
  return routes
    .flatMap((route) => route.tiers.filter((tier) => tier.name === "standard"))
    .toSorted((left, right) =>
      combinedPrice(left).comparedTo(combinedPrice(right)),
    )[0];
}

function buildPricing(tier: Tier) {
  const audioInput = tier.price_variants?.find(
    (variant) =>
      variant.role === "input" && variant.constraints?.modality === "audio",
  );

  return compactObject({
    input: nonNegativeNumber(tier.input_price),
    output: nonNegativeNumber(tier.output_price),
    cache_read: nonNegativeNumber(tier.cache_read_price),
    cache_write: nonNegativeNumber(tier.cache_write_price),
    input_audio: nonNegativeNumber(audioInput?.price),
  });
}

function supportsCapability(
  routes: readonly Route[],
  capability: Capability,
): boolean | undefined {
  const values = routes.map((route) => route.capabilities[capability]);

  if (values.includes(true)) return true;
  return values.includes(false) ? false : undefined;
}

function largestLimit(
  values: readonly (number | null | undefined)[],
): number | undefined {
  return integerGreaterThanZero(Math.max(...values.map((value) => value ?? 0)));
}

function buildLimit(routes: readonly Route[]) {
  const context = largestLimit(routes.map((route) => route.context_window));
  const output = largestLimit(routes.map((route) => route.max_output_tokens));
  const isPlaceholderOutput =
    context !== undefined &&
    output !== undefined &&
    placeholderOutputShare.mul(context).lte(output);

  return compactObject({
    context,
    output: isPlaceholderOutput ? undefined : output,
  });
}

export const aurikoProvider: ProviderDefinition = {
  name: "auriko",
  outputDirectory: "data/providers/auriko/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.auriko.ai/v1/directory/models",
      { schema: responseSchema, label: "Auriko directory API error" },
    );

    const models = Object.entries(response.models).flatMap(([id, model]) => {
      const routes = model.providers.filter(isServed);
      return routes.length > 0 ? [{ id, model, routes }] : [];
    });

    if (models.length === 0) {
      throw new Error("Auriko directory API returned no served models");
    }

    progress?.tick(
      `api.auriko.ai/v1/directory/models (${models.length})`,
      true,
    );

    return models.map(({ id, model, routes }) => {
      const tier = cheapestStandardTier(routes);

      return compactObject({
        id,
        name: model.display_name ?? id,
        features: compactObject({
          attachment: supportsCapability(routes, "supports_vision"),
          reasoning: supportsCapability(routes, "supports_reasoning"),
          tool_call: supportsCapability(routes, "supports_tools"),
          structured_output: supportsCapability(
            routes,
            "supports_structured_output",
          ),
          temperature: model.supported_parameters
            ? hasAnyString(model.supported_parameters, "temperature")
            : undefined,
        }),
        pricing: tier ? buildPricing(tier) : undefined,
        limit: buildLimit(routes),
        modalities: compactObject({
          input: filterModalities(
            routes.flatMap((route) => route.input_modalities ?? []),
          ),
          output: filterModalities(
            routes.flatMap((route) => route.output_modalities ?? []),
          ),
        }),
      });
    });
  },
};
