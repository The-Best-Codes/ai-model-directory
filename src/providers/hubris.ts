import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const rubPriceSchema = z.number().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number().nullish(),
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
  data: z.array(apiModelSchema),
  fx: z.object({ usd_rub: z.number().positive() }),
});

function rubToUsd(value: number | null | undefined, usdRub: Decimal) {
  return value === null || value === undefined || value < 0
    ? undefined
    : new Decimal(value).div(usdRub).toNumber();
}

export const hubrisProvider: ProviderDefinition = {
  name: "hubris",
  outputDirectory: "data/providers/hubris/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.hubris.pw/v1/models", {
      schema: responseSchema,
      label: "Hubris API error",
    });

    progress?.tick(`api.hubris.pw/v1/models (${response.data.length})`, true);

    const usdRub = new Decimal(response.fx.usd_rub);

    return response.data.map((model) => {
      const parameters = model.supported_parameters;
      const pricing = model.pricing;

      return compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: {
          attachment: hasAttachmentSource(model.input_modalities) ?? false,
          reasoning:
            model.reasoning !== null && model.reasoning !== undefined
              ? true
              : hasAnyString(parameters, "reasoning", "reasoning_effort"),
          tool_call: hasAnyString(parameters, "tools", "tool_choice"),
          structured_output: hasAnyString(
            parameters,
            "structured_outputs",
            "response_format",
          ),
          temperature: hasAnyString(parameters, "temperature"),
        },
        pricing:
          pricing.unit === "token"
            ? compactObject({
                input: rubToUsd(pricing.input_rub_per_million, usdRub),
                output: rubToUsd(pricing.output_rub_per_million, usdRub),
                cache_read: rubToUsd(
                  pricing.input_cache_read_rub_per_million,
                  usdRub,
                ),
                cache_write: rubToUsd(
                  pricing.input_cache_write_rub_per_million,
                  usdRub,
                ),
              })
            : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_completion_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: filterModalities(model.output_modalities),
        }),
      });
    });
  },
};
