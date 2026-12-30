import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { filterModalities } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const regionSchema = z.object({
  id: z.string(),
  locode: z.string(),
  pricing: z
    .object({
      currency: z.literal("USD"),
      prompt_per_1m_tokens: z.number().nonnegative().optional(),
      completion_per_1m_tokens: z.number().nonnegative().optional(),
      cache_read_per_1m_tokens: z.number().nonnegative().optional(),
      cache_write_per_1m_tokens: z.number().nonnegative().optional(),
      context_tiers: z
        .array(z.object({ threshold_tokens: z.number() }))
        .optional(),
    })
    .optional(),
  carbon_metrics: z
    .record(
      z.string(),
      z.object({ grid_carbon_intensity_gco2_per_kwh: z.number().optional() }),
    )
    .optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  modality: z.string().optional(),
  endpoints: z.array(z.string()),
  context_length: z.number().optional(),
  max_output_tokens: z.number().optional(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).optional(),
      output_modalities: z.array(z.string()).optional(),
    })
    .optional(),
  capabilities: z
    .object({
      function_calling: z.boolean().optional(),
      reasoning: z.boolean().optional(),
    })
    .optional(),
  regions: z.array(regionSchema).optional(),
  auto_routing: z.object({ default_routes: z.array(z.string()) }).optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;
type Region = z.infer<typeof regionSchema>;

function normalizeModalities(
  values: readonly string[] | undefined,
): ModelModality[] | undefined {
  return filterModalities(
    values?.map((value) => (value === "document" ? "file" : value)),
  );
}

function gridCarbonIntensity(region: Region): number {
  return Math.min(
    ...Object.values(region.carbon_metrics ?? {}).map(
      (metrics) => metrics.grid_carbon_intensity_gco2_per_kwh ?? Infinity,
    ),
  );
}

function defaultRegion(
  model: ApiModel,
  regionsById: ReadonlyMap<string, Region>,
): Region | undefined {
  if (model.auto_routing) {
    return regionsById.get(model.auto_routing.default_routes[0] ?? "");
  }

  const regions = model.regions ?? [];

  return (
    regions.find(({ locode }) => locode === "global") ??
    regions.toSorted((a, b) =>
      gridCarbonIntensity(a) < gridCarbonIntensity(b) ? -1 : 1,
    )[0]
  );
}

function tokenLimits(model: ApiModel, region: Region | undefined) {
  const context = integerGreaterThanZero(model.context_length);
  const output = integerGreaterThanZero(model.max_output_tokens);
  const isBelowPricedContext = region?.pricing?.context_tiers?.some(
    ({ threshold_tokens }) =>
      context !== undefined && context <= threshold_tokens,
  );

  if (isBelowPricedContext) {
    return compactObject({ output });
  }

  return compactObject({
    context,
    output: output === context ? undefined : output,
  });
}

export const lowrouterProvider: ProviderDefinition = {
  name: "lowrouter",
  outputDirectory: "data/providers/lowrouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.lowrouter.ai/v1/models?currency=usd",
      {
        schema: responseSchema,
        label: "LowRouter API error",
      },
    );

    progress?.tick(
      `api.lowrouter.ai/v1/models (${response.data.length})`,
      true,
    );

    const regionsById = new Map(
      response.data.flatMap((model) =>
        (model.regions ?? []).map((region) => [region.id, region] as const),
      ),
    );
    const callableModels = response.data.filter(
      ({ endpoints }) => endpoints.length > 0,
    );

    return callableModels.map((model) => {
      const input = normalizeModalities(model.architecture?.input_modalities);
      const region = defaultRegion(model, regionsById);

      return compactObject({
        id: model.id,
        name: model.id,
        features: compactObject({
          attachment: input
            ? input.some((entry) => entry !== "text")
            : undefined,
          reasoning: model.capabilities?.reasoning,
          tool_call:
            model.modality === "embedding"
              ? undefined
              : model.capabilities?.function_calling,
        }),
        pricing: compactObject({
          input: region?.pricing?.prompt_per_1m_tokens,
          output: region?.pricing?.completion_per_1m_tokens,
          cache_read: region?.pricing?.cache_read_per_1m_tokens,
          cache_write: region?.pricing?.cache_write_per_1m_tokens,
        }),
        limit: tokenLimits(model, region),
        modalities: compactObject({
          input,
          output: normalizeModalities(model.architecture?.output_modalities),
        }),
      });
    });
  },
};
