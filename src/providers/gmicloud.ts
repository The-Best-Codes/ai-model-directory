import Decimal from "decimal.js";
import { z } from "zod";

import { markdownTables } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const microDollarsPerDollar = new Decimal(1_000_000);

const serverlessDeploymentType = "llm_proxy";

const documentedModalities: Record<string, ModelModality | undefined> = {
  Text: "text",
  Image: "image",
  Video: "video",
  Audio: "audio",
};

const tierSchema = z.object({
  threshold: z.number(),
  inputPrice: z.number().nullish(),
  outputPrice: z.number().nullish(),
  cacheReadPrice: z.number().nullish(),
  cacheWritePrice: z.number().nullish(),
  ephemeral5mInputPrice: z.number().nullish(),
  ephemeral30mInputPrice: z.number().nullish(),
});

const apiModelSchema = z.object({
  artifact_data: z.object({
    status: z.string(),
    deployment_type: z.string().nullish(),
  }),
  artifact_metadata: z.object({
    artifact_name: z.string(),
    artifact_tags: z.array(z.string()),
    model_info: z.object({ context_length: z.number().nullish() }).nullish(),
  }),
  model_price: z
    .object({
      modelName: z.string(),
      billingType: z.string(),
      pricePer1mPromptToken: z.number().nullish(),
      pricePer1mCompletionToken: z.number().nullish(),
      tiers: z.array(tierSchema).nullish(),
    })
    .nullish(),
});

const responseSchema = z.array(apiModelSchema).min(1);

function dollars(microDollars: number | null | undefined) {
  return microDollars === null || microDollars === undefined || microDollars < 0
    ? undefined
    : new Decimal(microDollars).div(microDollarsPerDollar).toNumber();
}

function parseModalities(value: string | undefined) {
  const modalities = value
    ?.split(",")
    .flatMap((entry) => documentedModalities[entry.trim()] ?? []);

  return modalities?.length ? modalities : undefined;
}

function parseDocumentation(text: string) {
  const models = new Map(
    text.split(/^(?=# .+\nSource: )/m).flatMap((section) => {
      const id = section.match(/\*\*Model ID\*\*\s+```.*\n(.+)\n/)?.[1]?.trim();
      const name = section.match(/^# (.+)/)?.[1]?.trim();

      if (!id || !name || !section.includes("/model-quickstarts/text/")) {
        return [];
      }

      const details = new Map(
        markdownTables(section)
          .flat()
          .map(([label, value]) => [label, value]),
      );

      return [
        [
          id,
          {
            name,
            input: parseModalities(details.get("Input")),
            output: parseModalities(details.get("Output")),
            reasoning: /reasoning\\?_effort/.test(section) || undefined,
            toolCall: section.includes('"tools": [') || undefined,
          },
        ] as const,
      ];
    }),
  );

  if (models.size === 0) {
    throw new Error("GMI Cloud model documentation was not found");
  }

  return models;
}

export const gmicloudProvider: ProviderDefinition = {
  name: "gmicloud",
  outputDirectory: "data/providers/gmicloud/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(
      "https://console.gmicloud.ai/api/v1/ie/artifact/get_public_artifacts",
      { schema: responseSchema, label: "GMI Cloud artifacts API error" },
    );

    const artifactsByModel = Map.groupBy(
      response.flatMap((artifact) =>
        artifact.artifact_data.status === "ACTIVE" &&
        artifact.model_price?.billingType === "llm"
          ? [
              {
                artifact,
                price: artifact.model_price,
                serverless:
                  artifact.artifact_data.deployment_type ===
                  serverlessDeploymentType,
              },
            ]
          : [],
      ),
      ({ price }) => price.modelName,
    );

    if (artifactsByModel.size === 0) {
      throw new Error("GMI Cloud artifacts API returned no active models");
    }

    progress?.tick(
      `console.gmicloud.ai/api/v1/ie/artifact/get_public_artifacts (${artifactsByModel.size})`,
      true,
    );

    const documentation = parseDocumentation(
      await fetchText("https://docs.gmicloud.ai/llms-full.txt", {
        label: "GMI Cloud docs error",
      }),
    );

    progress?.tick(
      `docs.gmicloud.ai/llms-full.txt (${documentation.size})`,
      true,
    );

    return [...artifactsByModel].map(([id, entries]) => {
      const { artifact, price, serverless } =
        entries.find((entry) => entry.serverless) ?? entries[0]!;
      const metadata = artifact.artifact_metadata;
      const documented = documentation.get(id);
      const embedding = metadata.artifact_tags.includes("Embedding");
      const tier = price.tiers?.find((entry) => entry.threshold === 0);
      const flatPrice = serverless
        ? {
            inputPrice: price.pricePer1mPromptToken,
            outputPrice: price.pricePer1mCompletionToken,
          }
        : undefined;
      const { inputPrice, outputPrice } = tier ?? flatPrice ?? {};

      return compactObject({
        id,
        name: documented?.name ?? metadata.artifact_name,
        features: compactObject({
          attachment: documented?.input?.some((entry) => entry !== "text"),
          reasoning: documented?.reasoning,
          tool_call: documented?.toolCall,
        }),
        limit: compactObject({
          context: integerGreaterThanZero(metadata.model_info?.context_length),
        }),
        pricing: compactObject({
          input: dollars(inputPrice),
          output: embedding ? undefined : dollars(outputPrice),
          cache_read: dollars(tier?.cacheReadPrice) || undefined,
          cache_write:
            dollars(
              tier?.cacheWritePrice ??
                tier?.ephemeral5mInputPrice ??
                tier?.ephemeral30mInputPrice,
            ) || undefined,
        }),
        modalities: embedding
          ? undefined
          : compactObject({
              input: documented?.input,
              output: documented?.output ?? ["text" as const],
            }),
      });
    });
  },
};
