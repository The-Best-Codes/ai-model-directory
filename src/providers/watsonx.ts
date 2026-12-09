import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const inferenceFunctions = new Set([
  "text_chat",
  "text_generation",
  "image_chat",
  "embedding",
  "rerank",
]);

const apiModelSchema = z.object({
  model_id: z.string(),
  label: z.string().nullish(),
  functions: z.array(z.object({ id: z.string() })),
  model_limits: z
    .object({ max_sequence_length: z.number().nullish() })
    .nullish(),
  lifecycle: z.array(
    z.object({ id: z.string(), start_date: z.string().nullish() }),
  ),
});

const responseSchema = z.object({ resources: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;

function isWithdrawn(model: ApiModel, today: string) {
  return model.lifecycle.some(
    (entry) =>
      entry.id === "withdrawn" &&
      entry.start_date !== null &&
      entry.start_date !== undefined &&
      entry.start_date <= today,
  );
}

export const watsonxProvider: ProviderDefinition = {
  name: "watsonx",
  outputDirectory: "data/providers/watsonx/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://us-south.ml.cloud.ibm.com/ml/v1/foundation_model_specs?version=2025-06-01&limit=200",
      { schema: responseSchema, label: "watsonx.ai model specs API error" },
    );

    const today = new Date().toISOString().slice(0, 10);
    const models = response.resources.filter(
      (model) =>
        !isWithdrawn(model, today) &&
        model.functions.some((entry) => inferenceFunctions.has(entry.id)),
    );

    progress?.tick(
      `us-south.ml.cloud.ibm.com/ml/v1/foundation_model_specs (${models.length})`,
      true,
    );

    return models.map((model) => {
      const functions = new Set(model.functions.map((entry) => entry.id));
      const chat =
        functions.has("text_chat") || functions.has("text_generation");
      const vision = functions.has("image_chat");

      return compactObject({
        id: model.model_id,
        name: model.label ?? model.model_id,
        features: chat
          ? {
              attachment: vision,
            }
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(
            model.model_limits?.max_sequence_length,
          ),
        }),
        modalities: chat
          ? {
              input: vision
                ? ["text" as const, "image" as const]
                : ["text" as const],
              output: ["text" as const],
            }
          : undefined,
      });
    });
  },
};
