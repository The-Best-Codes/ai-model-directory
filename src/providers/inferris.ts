import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.object({
  currency: z.literal("USD"),
  input_per_1m: z.string().nullish(),
  output_per_1m: z.string().nullish(),
  cache_read_per_1m: z.string().nullish(),
});

const apiModelSchema = z.object({
  id: z.string(),
  input_modalities: z.array(z.string()).nullish(),
  reasoning: z.boolean().nullish(),
  tool_calling: z.boolean().nullish(),
  price: priceSchema.nullish(),
});

const responseSchema = z.object({
  models: z.array(apiModelSchema).min(1),
});

function normalizeKey(id: string): string {
  return id.split("/").at(-1)!.toLowerCase().replace(/[.:]/g, "-");
}

function parsePrice(value: string | null | undefined): number | undefined {
  return value ? new Decimal(value).toNumber() : undefined;
}

export const inferrisProvider: ProviderDefinition = {
  name: "inferris",
  outputDirectory: "data/providers/inferris/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://inferris.ai/models.json", {
      schema: responseSchema,
      label: "Inferris models API error",
    });

    progress?.tick(`inferris.ai/models.json (${response.models.length})`, true);

    const openrouterModels = await openrouterProvider.fetchModels();
    const openrouterByKey = new Map<string, ModelRecord>();

    for (const model of openrouterModels) {
      const key = normalizeKey(model.id);

      if (!openrouterByKey.has(key)) {
        openrouterByKey.set(key, model);
      }
    }

    progress?.tick(
      `openrouter.ai/api/v1/models (${openrouterModels.length})`,
      true,
    );

    return response.models.map((model) => {
      const matched = openrouterByKey.get(normalizeKey(model.id));
      const inputModalities =
        filterModalities(model.input_modalities) ?? matched?.modalities?.input;

      return compactObject({
        id: model.id,
        name: matched?.name ?? model.id,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date: matched?.release_date,
        open_weights: matched?.open_weights,
        features: compactObject({
          ...matched?.features,
          attachment: hasAttachmentSupport(inputModalities),
          reasoning: model.reasoning ?? matched?.features?.reasoning,
          tool_call: model.tool_calling ?? matched?.features?.tool_call,
        }),
        pricing: compactObject({
          input: parsePrice(model.price?.input_per_1m),
          output: parsePrice(model.price?.output_per_1m),
          cache_read: parsePrice(model.price?.cache_read_per_1m),
        }),
        limit: compactObject({ context: matched?.limit?.context }),
        modalities: compactObject({
          input: inputModalities,
          output: matched?.modalities?.output,
        }),
      });
    });
  },
};
