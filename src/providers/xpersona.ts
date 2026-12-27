import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  context_length: z.number().nullish(),
  max_completion_tokens: z.number().nullish(),
  xpersona_max_completion_tokens: z.number().nullish(),
});

const responseSchema = z.object({
  data: z.array(apiModelSchema).min(1),
});

const priceSchema = z.object({
  id: z.string(),
  currency: z.literal("usd"),
  unit: z.literal("per_1m_tokens"),
  retail: z.object({
    inputPer1M: z.number(),
    cachedInputPer1M: z.number().nullish(),
    outputPer1M: z.number(),
  }),
});

const pricingResponseSchema = z.object({
  data: z.array(priceSchema).min(1),
});

type CatalogEntry = { name: string; capabilities: Set<string> };

function parseCatalog(html: string): Map<string, CatalogEntry> {
  const entries = new Map<string, CatalogEntry>();

  for (const card of html.split("<article").slice(1)) {
    const id = card.match(/aria-label="Copy model ID ([^"]+)"/)?.[1];
    const name = card.match(/<h3[^>]*>([^<]+)<\/h3>/)?.[1];

    if (id && name) {
      const capabilities = new Set(
        [
          ...card.matchAll(/<span class="rounded-full[^>]*>([^<]+)<\/span>/g),
        ].map((match) => match[1]!),
      );

      entries.set(id, { name, capabilities });
    }
  }

  if (
    ![...entries.values()].some((entry) =>
      entry.capabilities.has("Function calling"),
    )
  ) {
    throw new Error("Xpersona model catalog returned no model capabilities");
  }

  return entries;
}

export const xpersonaProvider: ProviderDefinition = {
  name: "xpersona",
  outputDirectory: "data/providers/xpersona/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson("https://www.xpersona.co/v1/models", {
      schema: responseSchema,
      label: "Xpersona API error",
    });

    progress?.tick(`xpersona.co/v1/models (${response.data.length})`, true);

    const pricing = await fetchJson("https://www.xpersona.co/v1/pricing", {
      schema: pricingResponseSchema,
      label: "Xpersona pricing API error",
    });
    const prices = new Map(
      pricing.data.map((price) => [price.id, price.retail]),
    );

    progress?.tick(`xpersona.co/v1/pricing (${prices.size})`, true);

    const catalog = parseCatalog(
      await fetchText("https://www.xpersona.co/models", {
        label: "Xpersona model catalog error",
      }),
    );

    progress?.tick(`xpersona.co/models (${catalog.size})`, true);

    return response.data.map((model) => {
      const price = prices.get(model.id);
      const entry = catalog.get(model.id);
      const imageInput = entry?.capabilities.has("Image input") ?? false;

      return compactObject({
        id: model.id,
        name: entry?.name ?? model.id,
        features: compactObject({
          attachment: imageInput || undefined,
          reasoning: entry?.capabilities.has("Reasoning"),
          tool_call: entry?.capabilities.has("Function calling") || undefined,
        }),
        pricing: compactObject({
          input: nonNegativeNumber(price?.inputPer1M),
          output: nonNegativeNumber(price?.outputPer1M),
          cache_read: nonNegativeNumber(price?.cachedInputPer1M),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(
            model.xpersona_max_completion_tokens ?? model.max_completion_tokens,
          ),
        }),
        modalities: {
          input: imageInput ? ["text", "image"] : ["text"],
          output: ["text"],
        },
      });
    });
  },
};
