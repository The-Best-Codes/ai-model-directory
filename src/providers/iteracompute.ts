import * as cheerio from "cheerio";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { filterModalities } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.string().nullish();

const limitsSchema = z
  .object({
    context_tokens: z.number().nullish(),
    max_output_tokens: z.number().nullish(),
  })
  .nullish();

const apiModelSchema = z.object({
  id: z.string(),
  model_disclosure: z.object({
    model_parameters: z
      .object({
        limits: limitsSchema,
        features: z
          .object({
            tools: z.boolean().nullish(),
            reasoning: z.boolean().nullish(),
            vision: z.boolean().nullish(),
            json_mode: z.boolean().nullish(),
            streaming: z.boolean().nullish(),
            image_generation: z.boolean().nullish(),
          })
          .nullish(),
        parameters: z
          .object({
            temperature: z.object({ supported: z.boolean() }).nullish(),
          })
          .nullish(),
      })
      .nullish(),
  }),
  context_window: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  model_specification: limitsSchema,
  deployment_limits: z
    .object({ max_input_tokens: z.number().nullish() })
    .nullish(),
  pricing: z.object({
    currency: z.literal("USD"),
    unit: z.literal("per_1m_tokens"),
    input: priceSchema,
    cached_input: priceSchema,
    cache_write: priceSchema,
    output: priceSchema,
    parameters: z
      .object({
        output_cost_per_image_token: z.number().nullish(),
        off_peak_pricing: z
          .object({
            input_cost_per_token: z.number().nullish(),
            output_cost_per_token: z.number().nullish(),
            cache_read_input_token_cost: z.number().nullish(),
          })
          .nullish(),
      })
      .nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type CatalogEntry = {
  name?: string;
  input?: ModelModality[];
  output?: ModelModality[];
};

function parseCatalog(html: string) {
  const $ = cheerio.load(html);
  const entries = new Map<string, CatalogEntry>();

  $("tr[data-model-type]").each((_, element) => {
    const row = $(element);
    const id = row.find("[data-copy-model]").attr("data-copy-model");

    if (!id) return;

    entries.set(id, {
      name: row.attr("data-sort-name")?.trim() || undefined,
      input: filterModalities(row.attr("data-input-types")?.split(/\s+/)),
      output: filterModalities(row.attr("data-model-type")?.split(/\s+/)),
    });
  });

  return entries;
}

function modelLimit(model: z.infer<typeof apiModelSchema>) {
  const limits = model.model_disclosure.model_parameters?.limits;
  const context = integerGreaterThanZero(
    model.model_specification?.context_tokens ??
      model.context_window ??
      limits?.context_tokens,
  );
  const input = integerGreaterThanZero(
    model.deployment_limits?.max_input_tokens ?? limits?.context_tokens,
  );
  const output = integerGreaterThanZero(
    model.max_output_tokens ??
      model.model_specification?.max_output_tokens ??
      limits?.max_output_tokens,
  );

  return compactObject({
    context,
    input: input && context && input < context ? input : undefined,
    output: output === context ? undefined : output,
  });
}

function modelPricing({ pricing }: z.infer<typeof apiModelSchema>) {
  const offPeak = pricing.parameters?.off_peak_pricing;
  const output =
    Number(pricing.output) === 0
      ? (pricing.parameters?.output_cost_per_image_token ?? pricing.output)
      : pricing.output;

  return compactObject({
    input: price(offPeak?.input_cost_per_token ?? pricing.input),
    output: price(offPeak?.output_cost_per_token ?? output),
    cache_read: price(
      offPeak?.cache_read_input_token_cost ?? pricing.cached_input,
    ),
    cache_write: price(pricing.cache_write),
  });
}

function price(value: string | number | null | undefined) {
  return value === null || value === undefined
    ? undefined
    : nonNegativeNumber(Number(value));
}

export const iteracomputeProvider: ProviderDefinition = {
  name: "iteracompute",
  outputDirectory: "data/providers/iteracompute/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.iteracompute.com/v1/models", {
      schema: responseSchema,
      label: "IteraCompute API error",
    });

    progress?.tick(
      `api.iteracompute.com/v1/models (${response.data.length})`,
      true,
    );

    const catalog = await fetchText("https://iteracompute.com/models/", {
      label: "IteraCompute model catalog error",
    }).then(parseCatalog);

    if (catalog.size === 0) {
      throw new Error("IteraCompute model catalog contained no models");
    }

    progress?.tick(`iteracompute.com/models (${catalog.size})`, true);

    return response.data.map((model) => {
      const entry = catalog.get(model.id);
      const parameters = model.model_disclosure.model_parameters;
      const features = parameters?.features;
      const chat = features?.streaming === true;
      const input: ModelModality[] = features?.vision
        ? ["text", "image"]
        : ["text"];
      const output: ModelModality[] = features?.image_generation
        ? ["text", "image"]
        : ["text"];

      return compactObject({
        id: model.id,
        name: entry?.name ?? model.id,
        features: chat
          ? compactObject({
              attachment: features?.vision ?? undefined,
              reasoning: features?.reasoning ?? undefined,
              tool_call: features?.tools ?? undefined,
              structured_output: features?.json_mode ?? undefined,
              temperature: parameters?.parameters?.temperature?.supported,
            })
          : undefined,
        pricing: modelPricing(model),
        limit: modelLimit(model),
        modalities:
          entry?.input && entry.output
            ? { input: entry.input, output: entry.output }
            : chat
              ? { input, output }
              : undefined,
      });
    });
  },
};
