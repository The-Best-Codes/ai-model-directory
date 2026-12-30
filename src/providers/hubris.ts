import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const rubPriceSchema = z.number().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
  context_length: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  max_completion_tokens: z.number().nullish(),
  pricing: z.object({
    unit: z.string(),
    currency: z.literal("RUB"),
    is_free: z.boolean().nullish(),
    input_rub_per_million: rubPriceSchema,
    output_rub_per_million: rubPriceSchema,
    input_cache_read_rub_per_million: rubPriceSchema,
    input_cache_write_rub_per_million: rubPriceSchema,
  }),
  reasoning: z.object({}).passthrough().nullish(),
});

const responseSchema = z.object({
  data: z.array(apiModelSchema).min(1),
  fx: z.object({ usd_rub: z.number().positive() }),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const schemaModalities = new Map([
  ["speech", "audio"],
  ["transcription", "text"],
]);

function rubToUsd(value: number | null | undefined, usdRub: Decimal) {
  return value === null || value === undefined || value < 0
    ? undefined
    : new Decimal(value).div(usdRub).toNumber();
}

function tokenPricing(model: ApiModel, usdRub: Decimal) {
  const pricing = model.pricing;

  if (pricing.unit !== "token") {
    return undefined;
  }

  const outputs = model.output_modalities ?? [];
  const returnsOnlyImages =
    outputs.includes("image") && !outputs.includes("text");

  return compactObject({
    input: rubToUsd(pricing.input_rub_per_million, usdRub),
    output: returnsOnlyImages
      ? undefined
      : rubToUsd(pricing.output_rub_per_million, usdRub),
    cache_read: rubToUsd(pricing.input_cache_read_rub_per_million, usdRub),
    cache_write: rubToUsd(pricing.input_cache_write_rub_per_million, usdRub),
  });
}

function statedOutputLimit(model: ApiModel, context: number | undefined) {
  const output = integerGreaterThanZero(model.max_completion_tokens);

  if (output === undefined || !model.output_modalities?.includes("text")) {
    return undefined;
  }

  const isPlaceholder =
    context !== undefined &&
    (output === context ||
      new Decimal(context).mul(0.9).floor().equals(output));

  return isPlaceholder ? undefined : output;
}

export const hubrisProvider: ProviderDefinition = {
  name: "hubris",
  outputDirectory: "data/providers/hubris/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.hubris.pro/v1/models?output_modalities=all",
      { schema: responseSchema, label: "Hubris API error" },
    );

    progress?.tick(`api.hubris.pro/v1/models (${response.data.length})`, true);

    const usdRub = new Decimal(response.fx.usd_rub);

    return response.data.map((model) => {
      const context = integerGreaterThanZero(model.context_length);
      const hasParameter = (...names: string[]) =>
        model.supported_parameters?.length
          ? hasAnyString(model.supported_parameters, ...names)
          : undefined;

      return compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
        features: compactObject({
          attachment: hasAttachmentSource(model.input_modalities),
          reasoning: model.reasoning
            ? true
            : hasParameter("reasoning", "reasoning_effort"),
          tool_call: hasParameter("tools", "tool_choice"),
          structured_output: hasParameter(
            "structured_outputs",
            "response_format",
          ),
          temperature: hasParameter("temperature"),
        }),
        pricing: tokenPricing(model, usdRub),
        limit: compactObject({
          context,
          output: statedOutputLimit(model, context),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: filterModalities(
            model.output_modalities?.map(
              (modality) => schemaModalities.get(modality) ?? modality,
            ),
          ),
        }),
      });
    });
  },
};
