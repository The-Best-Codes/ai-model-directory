import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  context_length: z.number().optional(),
  max_completion_tokens: z.number().optional(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).nullable().optional(),
      output_modalities: z.array(z.string()).nullable().optional(),
    })
    .optional(),
  pricing: z
    .object({
      prompt: z.string().optional(),
      completion: z.string().optional(),
      input_cache_read: z.string().optional(),
    })
    .optional(),
  supported_parameters: z.array(z.string()).nullish(),
});

const responseSchema = z.object({
  data: z.array(apiModelSchema).min(1),
  success: z.literal(true),
});

const catalogModelSchema = z.object({
  model_name: z.string(),
  display_name: z.string().nullish(),
  created: z.number().nullish(),
  context_length: z.number().nullish(),
  max_completion_tokens: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  model_ratio: z.number(),
  completion_ratio: z.number(),
  cache_ratio: z.number().nullish(),
  create_cache_ratio: z.number().nullish(),
  audio_ratio: z.number().nullish(),
  audio_completion_ratio: z.number().nullish(),
  token_unit: z.string().nullish(),
  is_free_tier: z.boolean().nullish(),
  is_routed: z.boolean().nullish(),
});

const catalogSchema = z.object({
  data: z.array(catalogModelSchema).min(1),
  success: z.literal(true),
});

type ApiModel = z.infer<typeof apiModelSchema>;
type CatalogModel = z.infer<typeof catalogModelSchema>;

const usdPerMillionPerRatio = 2;

function roundPrice(value: Decimal.Value): number {
  return new Decimal(value).toDecimalPlaces(6).toNumber();
}

function multiplyPrice(
  price: number | undefined,
  ...ratios: (number | null | undefined)[]
): number | undefined {
  if (price === undefined) {
    return undefined;
  }

  let result = new Decimal(price);

  for (const ratio of ratios) {
    if (ratio === null || ratio === undefined) {
      return undefined;
    }

    result = result.mul(ratio);
  }

  return roundPrice(result);
}

function tokenPrice(value: string | undefined): number | undefined {
  const price = pricePerMillion(value);

  return price === undefined ? undefined : roundPrice(price);
}

function buildPricing(model: ApiModel, catalog: CatalogModel | undefined) {
  if (catalog?.is_free_tier) {
    return { input: 0, output: 0 };
  }

  if (catalog?.token_unit && catalog.token_unit !== "token") {
    return {};
  }

  const routedInput = catalog?.is_routed
    ? multiplyPrice(usdPerMillionPerRatio, catalog.model_ratio)
    : undefined;
  const input = tokenPrice(model.pricing?.prompt) ?? routedInput;

  return compactObject({
    input,
    output:
      tokenPrice(model.pricing?.completion) ??
      multiplyPrice(routedInput, catalog?.completion_ratio),
    cache_read:
      tokenPrice(model.pricing?.input_cache_read) ??
      multiplyPrice(routedInput, catalog?.cache_ratio),
    cache_write: multiplyPrice(input, catalog?.create_cache_ratio),
    input_audio: multiplyPrice(input, catalog?.audio_ratio),
    output_audio: multiplyPrice(
      input,
      catalog?.audio_ratio,
      catalog?.audio_completion_ratio,
    ),
  });
}

function outputLimit(
  context: number | undefined,
  output: number | undefined,
): number | undefined {
  const placeholders =
    context === undefined
      ? []
      : [context, new Decimal(context).mul(0.9).floor().toNumber()];

  return output !== undefined && placeholders.includes(output)
    ? undefined
    : output;
}

export const orcarouterProvider: ProviderDefinition = {
  name: "orcarouter",
  outputDirectory: "data/providers/orcarouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const [response, catalog] = await Promise.all([
      fetchJson("https://api.orcarouter.ai/v1/models", {
        schema: responseSchema,
        label: "OrcaRouter API error",
      }),
      fetchJson("https://api.orcarouter.ai/api/pricing", {
        schema: catalogSchema,
        label: "OrcaRouter pricing API error",
      }),
    ]);
    const catalogById = new Map(
      catalog.data.map((entry) => [entry.model_name, entry]),
    );

    progress?.tick(
      `api.orcarouter.ai/v1/models (${response.data.length})`,
      true,
    );
    progress?.tick(
      `api.orcarouter.ai/api/pricing (${catalog.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const entry = catalogById.get(model.id);
      const inputModalities =
        model.architecture?.input_modalities ?? entry?.input_modalities;
      const outputModalities =
        model.architecture?.output_modalities ?? entry?.output_modalities;
      const supportedParameters =
        model.supported_parameters ?? entry?.supported_parameters;
      const parameters =
        supportedParameters && supportedParameters.length > 0
          ? supportedParameters
          : undefined;
      const context = integerGreaterThanZero(
        model.context_length ?? entry?.context_length,
      );

      return compactObject({
        id: model.id,
        name: (model.name ?? entry?.display_name)?.trim() || undefined,
        release_date: timestampFromUnixSeconds(entry?.created),
        features: compactObject({
          attachment: hasAttachmentSource(inputModalities),
          reasoning: parameters
            ? hasAnyString(
                parameters,
                "reasoning",
                "reasoning_effort",
                "include_reasoning",
                "enable_thinking",
                "thinking",
                "thinking_budget",
              )
            : undefined,
          tool_call: parameters
            ? hasAnyString(parameters, "tools", "tool_choice")
            : undefined,
          structured_output: parameters
            ? hasAnyString(parameters, "structured_outputs", "response_format")
            : undefined,
          temperature: parameters
            ? hasAnyString(parameters, "temperature")
            : undefined,
        }),
        pricing: buildPricing(model, entry),
        limit: compactObject({
          context,
          output: outputLimit(
            context,
            integerGreaterThanZero(
              model.max_completion_tokens ?? entry?.max_completion_tokens,
            ),
          ),
        }),
        modalities: compactObject({
          input: filterModalities(inputModalities),
          output: filterModalities(outputModalities),
        }),
      });
    });
  },
};
