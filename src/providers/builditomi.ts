import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const tokenPriceSchema = z.array(
  z.object({ type: z.string(), unit: z.string(), cost_usd: z.string() }),
);

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  input_modalities: z.array(
    z.object({
      type: z.string(),
      supported_inputs: z
        .object({
          max_context_length: z.object({ value: z.number() }).nullish(),
        })
        .nullish(),
      pricing: tokenPriceSchema.nullish(),
    }),
  ),
  output_modalities: z.array(
    z.object({
      type: z.string(),
      max_length: z.object({ value: z.number() }).nullish(),
      supported_parameters: z.record(z.string(), z.unknown()).nullish(),
      pricing: tokenPriceSchema.nullish(),
    }),
  ),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

function tokenPrice(
  prices: z.infer<typeof tokenPriceSchema> | null | undefined,
  type: string,
): number | undefined {
  return pricePerMillion(
    prices?.find((price) => price.type === type && price.unit === "token")
      ?.cost_usd,
  );
}

export const builditomiProvider: ProviderDefinition = {
  name: "builditomi",
  outputDirectory: "data/providers/builditomi/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.builditomi.com/v1/catalog", {
      schema: responseSchema,
      label: "BuildItOmi API error",
    });

    progress?.tick(
      `api.builditomi.com/v1/catalog (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const inputTypes = model.input_modalities.map(({ type }) => type);
      const outputTypes = model.output_modalities.map(({ type }) => type);
      const textInput = model.input_modalities.find(
        ({ type }) => type === "text",
      );
      const textOutput = model.output_modalities.find(
        ({ type }) => type === "text",
      );
      const parameters = textOutput?.supported_parameters ?? {};

      return compactObject({
        id: model.id,
        name: model.name,
        open_weights: false,
        features: {
          attachment: hasAttachmentSource(inputTypes),
          reasoning: "reasoning" in parameters,
          tool_call: "tools" in parameters,
          structured_output: "structured_outputs" in parameters,
          temperature: "temperature" in parameters,
        },
        pricing: compactObject({
          input: tokenPrice(textInput?.pricing, "prompt"),
          output: tokenPrice(textOutput?.pricing, "completion"),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(
            textInput?.supported_inputs?.max_context_length?.value,
          ),
          output: integerGreaterThanZero(textOutput?.max_length?.value),
        }),
        modalities: compactObject({
          input: filterModalities(inputTypes),
          output: filterModalities(outputTypes),
        }),
      });
    });
  },
};
