import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { integerGreaterThanZero, normalizeModelId } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { hasAttachmentSupport } from "./helpers.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const documentedInputs = new Set<ModelModality>(["text", "image"]);

const priceSchema = z.number().nonnegative().nullish();

const catalogModelSchema = z.object({
  model: z.string(),
  type: z.string(),
  context_tokens: z.number().nullish(),
  per_million_tokens: z
    .object({
      input: priceSchema,
      output: priceSchema,
      cache_read: priceSchema,
      cache_write: priceSchema,
      audio_input: priceSchema,
    })
    .nullish(),
});

const responseSchema = z.object({
  data: z.object({
    currency: z.literal("USD"),
    items: z.array(catalogModelSchema),
  }),
});

type CatalogModel = z.infer<typeof catalogModelSchema>;

function openrouterKey(id: string): string {
  return normalizeModelId(id.split("/").at(-1)!);
}

function tokenPricing({ per_million_tokens: prices }: CatalogModel) {
  return compactObject({
    input: prices?.input ?? undefined,
    output: prices?.output ?? undefined,
    cache_read: prices?.cache_read ?? undefined,
    cache_write: prices?.cache_write ?? undefined,
    input_audio: prices?.audio_input ?? undefined,
  });
}

export const flatkeyProvider: ProviderDefinition = {
  name: "flatkey",
  outputDirectory: "data/providers/flatkey/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(
      "https://flatkey.ai/api/models/price-index",
      {
        schema: responseSchema,
        label: "Flatkey price index error",
      },
    );

    const models = response.data.items
      .filter(
        (model) =>
          model.type === "text" &&
          typeof model.per_million_tokens?.input === "number" &&
          typeof model.per_million_tokens.output === "number",
      )
      .filter(
        (model, index, all) =>
          all.findIndex(
            (other) =>
              normalizeModelId(other.model) === normalizeModelId(model.model),
          ) === index,
      );

    progress?.tick(
      `flatkey.ai/api/models/price-index (${models.length})`,
      true,
    );

    const openrouterModels = await openrouterProvider.fetchModels();
    const openrouterByKey = new Map<string, ModelRecord>();

    for (const model of openrouterModels) {
      const key = openrouterKey(model.id);

      if (!openrouterByKey.has(key)) {
        openrouterByKey.set(key, model);
      }
    }

    progress?.tick(
      `openrouter.ai/api/v1/models (${openrouterModels.length})`,
      true,
    );

    return models.map((model) => {
      const matched = openrouterByKey.get(openrouterKey(model.model));
      const input = matched?.modalities?.input?.filter((modality) =>
        documentedInputs.has(modality),
      );

      return compactObject({
        id: model.model,
        name: matched?.name ?? model.model,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date: matched?.release_date,
        open_weights: matched?.open_weights,
        features:
          matched &&
          compactObject({
            ...matched.features,
            attachment: hasAttachmentSupport(input),
          }),
        pricing: tokenPricing(model),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_tokens),
        }),
        modalities: compactObject({ input, output: ["text" as const] }),
      });
    });
  },
};
