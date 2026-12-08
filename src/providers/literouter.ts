import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.object({
  input: z.number().nullish(),
  output: z.number().nullish(),
  cache_read: z.number().nullish(),
  cache_write: z.number().nullish(),
});

const responseSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      display_name: z.string().nullish(),
      modality: z.array(z.string()).nullish(),
      input_modalities: z.array(z.string()).nullish(),
      output_modalities: z.array(z.string()).nullish(),
      context_window: z.number().nullish(),
      max_output_tokens: z.number().nullish(),
      release_date: z.string().nullish(),
      knowledge_cutoff: z.string().nullish(),
      supported_parameters: z.array(z.string()).nullish(),
      capabilities: z
        .object({
          tools: z.boolean().nullish(),
          reasoning: z.boolean().nullish(),
          structured_output: z.boolean().nullish(),
        })
        .nullish(),
      price_usd_per_1m: z.union([priceSchema, z.array(z.unknown())]).nullish(),
      payg_usd_per_1m: priceSchema.nullish(),
      free: z.boolean().nullish(),
    }),
  ),
});

type LiterouterPrice = z.infer<typeof priceSchema>;

function mapPricing(price: LiterouterPrice | undefined, free: boolean) {
  if (free) {
    return { input: 0, output: 0 };
  }

  return compactObject({
    input: nonNegativeNumber(price?.input),
    output: nonNegativeNumber(price?.output),
    cache_read: nonNegativeNumber(price?.cache_read),
    cache_write: nonNegativeNumber(price?.cache_write),
  });
}

export const literouterProvider: ProviderDefinition = {
  name: "literouter",
  outputDirectory: "data/providers/literouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);
    const response = await fetchJson("https://literouter.com/models", {
      schema: responseSchema,
      label: "LiteRouter models API error",
    });
    progress?.tick(`literouter.com/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const listPrice = Array.isArray(model.price_usd_per_1m)
        ? undefined
        : (model.price_usd_per_1m ?? undefined);

      return compactObject({
        id: model.id,
        name: model.display_name ?? undefined,
        release_date: timestampFromDateInput(model.release_date),
        knowledge_cutoff: timestampFromDateInput(model.knowledge_cutoff),
        features: compactObject({
          attachment: hasAttachmentSource(model.input_modalities),
          reasoning: model.capabilities?.reasoning ?? undefined,
          tool_call: model.capabilities?.tools ?? undefined,
          structured_output: model.capabilities?.structured_output ?? undefined,
          temperature: model.supported_parameters
            ? hasAnyString(model.supported_parameters, "temperature")
            : undefined,
        }),
        pricing: mapPricing(
          model.payg_usd_per_1m ?? listPrice,
          model.free === true,
        ),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_window),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: filterModalities(model.output_modalities ?? model.modality),
        }),
      });
    });
  },
};
