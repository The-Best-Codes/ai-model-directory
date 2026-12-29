import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
  license: z.string().nullish(),
  capabilities: z.array(z.string()).nullish(),
  modalities: z.array(z.string()).nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  context_length: z.number().nullish(),
  available: z.boolean(),
  suggested_input_price_per_million: z.number().nullish(),
  suggested_output_price_per_million: z.number().nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  providers: z
    .array(
      z.object({
        input_price_per_million: z.number().nullish(),
        cache_pricing: z
          .object({ read_per_million: z.number().nullish() })
          .nullish(),
      }),
    )
    .nullish(),
  contract: z
    .object({
      price_unit: z.string().nullish(),
      max_output_tokens: z.number().nullish(),
    })
    .nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

const openWeightLicenses = new Set(["apache-2.0", "mit"]);

export const kitaniProvider: ProviderDefinition = {
  name: "kitani",
  outputDirectory: "data/providers/kitani/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.kitani.ai/v1/models", {
      schema: responseSchema,
      label: "Kitani API error",
    });

    const models = response.data.filter((model) => model.available);

    progress?.tick(`api.kitani.ai/v1/models (${models.length})`, true);

    return models.map((model) => {
      const input = filterModalities(
        model.input_modalities ?? model.modalities,
      );
      const output = filterModalities(model.output_modalities) ?? [
        "text" as const,
      ];
      const context = integerGreaterThanZero(model.context_length);
      const maxOutput = integerGreaterThanZero(
        model.contract?.max_output_tokens,
      );
      const basePriceRoute = model.providers?.find(
        (route) =>
          route.input_price_per_million ===
          model.suggested_input_price_per_million,
      );
      const usdPerMillion =
        model.contract?.price_unit === undefined ||
        model.contract?.price_unit === null ||
        model.contract.price_unit === "USD per million tokens";

      return compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
        open_weights: openWeightLicenses.has(model.license?.toLowerCase() ?? "")
          ? true
          : undefined,
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: hasAnyString(model.capabilities, "reasoning"),
          tool_call: hasAnyString(model.capabilities, "tool use"),
          temperature: model.supported_parameters
            ? hasAnyString(model.supported_parameters, "temperature")
            : undefined,
        }),
        pricing: usdPerMillion
          ? compactObject({
              input: nonNegativeNumber(model.suggested_input_price_per_million),
              output: nonNegativeNumber(
                model.suggested_output_price_per_million,
              ),
              cache_read: nonNegativeNumber(
                basePriceRoute?.cache_pricing?.read_per_million,
              ),
            })
          : undefined,
        limit: compactObject({
          context,
          output: maxOutput === context ? undefined : maxOutput,
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
