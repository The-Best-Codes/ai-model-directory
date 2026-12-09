import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ProviderDefinition } from "./types.ts";

const microDollarsPerDollar = new Decimal(1_000_000);

const tierSchema = z.object({
  threshold: z.number(),
  inputPrice: z.number().nullish(),
  outputPrice: z.number().nullish(),
  cacheReadPrice: z.number().nullish(),
});

const apiModelSchema = z.object({
  artifact_data: z.object({ status: z.string() }),
  artifact_metadata: z.object({
    artifact_name: z.string(),
    artifact_tags: z.array(z.string()),
  }),
  model_price: z
    .object({
      modelName: z.string(),
      billingType: z.string(),
      tiers: z.array(tierSchema).nullish(),
    })
    .nullish(),
});

const responseSchema = z.array(apiModelSchema);

function dollars(microDollars: number | null | undefined) {
  return microDollars === null || microDollars === undefined || microDollars < 0
    ? undefined
    : new Decimal(microDollars).div(microDollarsPerDollar).toNumber();
}

export const gmicloudProvider: ProviderDefinition = {
  name: "gmicloud",
  outputDirectory: "data/providers/gmicloud/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://console.gmicloud.ai/api/v1/ie/artifact/get_public_artifacts",
      { schema: responseSchema, label: "GMI Cloud artifacts API error" },
    );

    const models = response.flatMap((artifact) =>
      artifact.artifact_data.status === "ACTIVE" &&
      artifact.model_price?.billingType === "llm"
        ? [{ artifact, price: artifact.model_price }]
        : [],
    );

    progress?.tick(
      `console.gmicloud.ai/api/v1/ie/artifact/get_public_artifacts (${models.length})`,
      true,
    );

    return models.map(({ artifact, price }) => {
      const tags = artifact.artifact_metadata.artifact_tags;
      const tier = price.tiers?.filter((entry) => entry.threshold === 0).at(0);
      const embedding = tags.includes("Embedding");

      return compactObject({
        id: price.modelName,
        name: artifact.artifact_metadata.artifact_name,
        pricing: tier
          ? compactObject({
              input: dollars(tier.inputPrice),
              output: embedding ? undefined : dollars(tier.outputPrice),
              cache_read: dollars(tier.cacheReadPrice) || undefined,
            })
          : undefined,
        modalities: embedding
          ? undefined
          : {
              input: tags.includes("Text-Image-to-Text")
                ? ["text" as const, "image" as const]
                : ["text" as const],
              output: ["text" as const],
            },
      });
    });
  },
};
