import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const pricingSchema = z.object({
  prompt: z.string().nullish(),
  completion: z.string().nullish(),
  input_cache_read: z.string().nullish(),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  kind: z.string(),
  context_length: z.number().nullish(),
  max_completion_tokens: z.number().nullish(),
  pricing: pricingSchema,
  pricing_offpeak: pricingSchema.nullish(),
  capabilities: z.object({
    reasoning: z.boolean().nullish(),
    structured_outputs: z.boolean().nullish(),
    tools: z.boolean().nullish(),
  }),
  supported_parameters: z.array(z.string()).nullish(),
  architecture: z.object({
    input_modalities: z.array(z.string()).nullish(),
    output_modalities: z.array(z.string()).nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

export const tokenifyProvider: ProviderDefinition = {
  name: "tokenify",
  outputDirectory: "data/providers/tokenify/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.tokenify.dev/v1/models", {
      schema: responseSchema,
      label: "Tokenify API error",
    });

    progress?.tick(
      `api.tokenify.dev/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const chat = model.kind === "chat";
      const capabilities = model.capabilities;
      const pricing = model.pricing_offpeak ?? model.pricing;
      const input = filterModalities(model.architecture.input_modalities);

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        features: chat
          ? compactObject({
              attachment: hasAttachmentSupport(input),
              reasoning: capabilities.reasoning ?? undefined,
              tool_call: capabilities.tools ?? undefined,
              structured_output: capabilities.structured_outputs ?? undefined,
              temperature: hasAnyString(
                model.supported_parameters,
                "temperature",
              ),
            })
          : undefined,
        pricing: chat
          ? compactObject({
              input: pricePerMillion(pricing.prompt),
              output: pricePerMillion(pricing.completion),
              cache_read: pricePerMillion(pricing.input_cache_read),
            })
          : undefined,
        limit: chat
          ? compactObject({
              context: integerGreaterThanZero(model.context_length),
              output: integerGreaterThanZero(model.max_completion_tokens),
            })
          : undefined,
        modalities: compactObject({
          input,
          output: filterModalities(model.architecture.output_modalities),
        }),
      });
    });
  },
};
