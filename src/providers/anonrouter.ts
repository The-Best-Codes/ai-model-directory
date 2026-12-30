import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const catalogImportDate = "2026-04-17";
const placeholderOutputShare = 0.9;

const outputByModality: Record<string, ModelModality> = {
  text: "text",
  image: "image",
  audio: "audio",
};

const routeSchema = z.object({
  callable: z.boolean(),
  contextTokens: z.number().nullish(),
  maxOutputTokens: z.number().nullish(),
  inputPriceUsdPerMillion: z.number().nullish(),
  outputPriceUsdPerMillion: z.number().nullish(),
  cacheReadPriceUsdPerMillion: z.number().nullish(),
  cacheWritePriceUsdPerMillion: z.number().nullish(),
  features: z.array(z.string()).nullish(),
});

const apiModelSchema = routeSchema.extend({
  id: z.string(),
  displayName: z.string().nullish(),
  primaryModality: z.string(),
  releasedAt: z.string().nullish(),
  additionalProviderRoutes: z.array(routeSchema).nullish(),
});

const routerSchema = z.object({
  id: z.string(),
  displayName: z.string().nullish(),
  contextTokens: z.number().nullish(),
  maxOutputTokens: z.number().nullish(),
  capabilities: z
    .object({ tools: z.boolean().optional(), vision: z.boolean().optional() })
    .nullish(),
});

const responseSchema = z.object({
  models: z.array(apiModelSchema).min(1),
  routers: z.array(routerSchema).min(1),
});

type ApiRoute = z.infer<typeof routeSchema>;
type ApiModel = z.infer<typeof apiModelSchema>;
type ApiRouter = z.infer<typeof routerSchema>;

const freeRouter: ModelRecord = {
  id: "anonrouter/free",
  name: "Free Models Router",
  pricing: { input: 0, output: 0 },
  modalities: { input: ["text"], output: ["text"] },
};

function combinedPrice(route: ApiRoute): Decimal {
  return new Decimal(route.inputPriceUsdPerMillion ?? Infinity).plus(
    route.outputPriceUsdPerMillion ?? 0,
  );
}

function cheapestRoute(routes: readonly ApiRoute[]): ApiRoute | undefined {
  return routes
    .filter((route) => typeof route.inputPriceUsdPerMillion === "number")
    .sort((a, b) => combinedPrice(a).cmp(combinedPrice(b)))[0];
}

function largestLimit(
  values: readonly (number | null | undefined)[],
): number | undefined {
  return integerGreaterThanZero(
    Math.max(0, ...values.map((value) => value ?? 0)),
  );
}

function statedOutputLimit(route: ApiRoute): number | undefined {
  const { contextTokens, maxOutputTokens } = route;

  return maxOutputTokens &&
    contextTokens &&
    new Decimal(contextTokens).mul(placeholderOutputShare).lte(maxOutputTokens)
    ? undefined
    : (maxOutputTokens ?? undefined);
}

function inputModalities(features: readonly string[]): ModelModality[] {
  return [
    "text",
    ...(hasAnyString(features, "vision") ? (["image"] as const) : []),
    ...(hasAnyString(features, "audio-input") ? (["audio"] as const) : []),
    ...(hasAnyString(features, "video-input") ? (["video"] as const) : []),
  ];
}

function toModel(model: ApiModel): ModelRecord {
  const routes = [model, ...(model.additionalProviderRoutes ?? [])].filter(
    (route) => route.callable,
  );
  const features = routes.flatMap((route) => route.features ?? []);
  const price = cheapestRoute(routes);
  const chat = model.primaryModality === "text";
  const embedding = model.primaryModality === "embeddings";
  const output = outputByModality[model.primaryModality];
  const input = chat ? inputModalities(features) : ["text" as const];

  return compactObject({
    id: model.id,
    name: model.displayName ?? model.id,
    release_date:
      model.releasedAt === catalogImportDate
        ? undefined
        : timestampFromDateInput(model.releasedAt),
    features:
      chat && features.length > 0
        ? {
            attachment: input.length > 1,
            reasoning: hasAnyString(features, "reasoning"),
            tool_call: hasAnyString(features, "tool-calling"),
            structured_output: hasAnyString(features, "json-schema"),
          }
        : undefined,
    pricing:
      price && (chat || embedding)
        ? compactObject({
            input: nonNegativeNumber(price.inputPriceUsdPerMillion),
            output: chat
              ? nonNegativeNumber(price.outputPriceUsdPerMillion)
              : undefined,
            cache_read: nonNegativeNumber(price.cacheReadPriceUsdPerMillion),
            cache_write: nonNegativeNumber(price.cacheWritePriceUsdPerMillion),
          })
        : undefined,
    limit: compactObject({
      context: largestLimit(routes.map((route) => route.contextTokens)),
      output: largestLimit(routes.map(statedOutputLimit)),
    }),
    modalities:
      output || embedding
        ? compactObject({ input, output: output ? [output] : undefined })
        : undefined,
  });
}

function toRouterModel(router: ApiRouter): ModelRecord {
  const vision = router.capabilities?.vision;

  return compactObject({
    id: router.id,
    name: router.displayName ?? router.id,
    features: compactObject({
      attachment: vision,
      tool_call: router.capabilities?.tools,
    }),
    limit: compactObject({
      context: integerGreaterThanZero(router.contextTokens),
      output: integerGreaterThanZero(router.maxOutputTokens),
    }),
    modalities: {
      input: vision ? ["text", "image"] : ["text"],
      output: ["text"],
    },
  });
}

export const anonrouterProvider: ProviderDefinition = {
  name: "anonrouter",
  outputDirectory: "data/providers/anonrouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://control.anonrouter.ai/v1/catalog/models",
      { schema: responseSchema, label: "AnonRouter catalog API error" },
    );

    const models = response.models.filter((model) => model.callable);

    progress?.tick(
      `control.anonrouter.ai/v1/catalog/models (${models.length})`,
      true,
    );

    return [
      ...models.map(toModel),
      ...response.routers.map(toRouterModel),
      freeRouter,
    ];
  },
};
