import { z } from "zod";

import { fetchJson, withBearerToken } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  created: z.number(),
  context_window: z.number().nullish(),
  max_tokens: z.number().nullish(),
  supports_reasoning: z.boolean().nullish(),
  supports_tools: z.boolean().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  supports_prompt_cache: z.boolean().nullish(),
  input_token_price: z.number().nullish(),
  output_token_price: z.number().nullish(),
  cache_read_token_price: z.number().nullish(),
  cache_write_token_price: z.number().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

export const ioNetProvider: ProviderDefinition = {
  name: "io-net",
  outputDirectory: "data/providers/io-net/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.intelligence.io.solutions/api/v1/models",
      {
        schema: responseSchema,
        headers: withBearerToken(process.env.IOINTELLIGENCE_API_KEY),
        label: "IO.NET API error",
      },
    );

    progress?.tick(
      `api.intelligence.io.solutions/api/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const supportsCache = model.supports_prompt_cache === true;
      const input = filterModalities(model.input_modalities);
      const context = integerGreaterThanZero(model.context_window);
      const output = integerGreaterThanZero(model.max_tokens);

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        release_date:
          model.created > 0
            ? timestampFromUnixSeconds(model.created)
            : undefined,
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: model.supports_reasoning ?? undefined,
          tool_call: model.supports_tools ?? undefined,
        }),
        pricing: compactObject({
          input: pricePerMillion(model.input_token_price),
          output: pricePerMillion(model.output_token_price),
          cache_read: supportsCache
            ? pricePerMillion(model.cache_read_token_price)
            : undefined,
          cache_write: supportsCache
            ? pricePerMillion(model.cache_write_token_price)
            : undefined,
        }),
        limit: compactObject({
          context,
          output: output === context ? undefined : output,
        }),
        modalities: compactObject({
          input,
          output: filterModalities(model.output_modalities),
        }),
      });
    });
  },
};
