import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import {
  filterModalities,
  hasAttachmentSource,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  input_modalities: z.array(z.string()).nullish(),
  pricing: z
    .object({
      currency: z.literal("USD"),
      input_per_mtok_usd: z.number().nullish(),
      output_per_mtok_usd: z.number().nullish(),
    })
    .nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const statusModelSchema = z.object({
  name: z.string(),
  type: z.string(),
  max_context_length: z.number().nullish(),
  capabilities: z.array(z.string()).nullish(),
});

const statusResponseSchema = z.array(statusModelSchema).min(1);

type StatusModel = z.infer<typeof statusModelSchema>;

const mediaOutputByType = new Map<string, ModelModality>([
  ["image", "image"],
  ["video", "video"],
  ["audio", "audio"],
]);

function mediaInput(model: StatusModel): ModelModality[] | undefined {
  const capabilities = model.capabilities ?? [];
  const input: ModelModality[] = [];

  if (capabilities.some((capability) => capability.startsWith("txt2"))) {
    input.push("text");
  }

  if (capabilities.some((capability) => capability.startsWith("img2"))) {
    input.push("image");
  }

  return input.length > 0 ? input : undefined;
}

function buildMediaModel(model: StatusModel): ModelRecord | undefined {
  const output = mediaOutputByType.get(model.type);

  if (!output) {
    return undefined;
  }

  const input = mediaInput(model);

  return compactObject({
    id: model.name,
    name: model.name,
    features: compactObject({ attachment: hasAttachmentSupport(input) }),
    modalities: compactObject({ input, output: [output] }),
  });
}

export const aipgProvider: ProviderDefinition = {
  name: "aipg",
  outputDirectory: "data/providers/aipg/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.aipowergrid.io/v1/models", {
      schema: responseSchema,
      label: "AI Power Grid API error",
    });

    progress?.tick(
      `api.aipowergrid.io/v1/models (${response.data.length})`,
      true,
    );

    const status = await fetchJson(
      "https://api.aipowergrid.io/v1/status/models",
      {
        schema: statusResponseSchema,
        label: "AI Power Grid model status API error",
      },
    );

    progress?.tick(
      `api.aipowergrid.io/v1/status/models (${status.length})`,
      true,
    );

    const contextByTextModel = new Map(
      status
        .filter((model) => model.type === "text")
        .map((model) => [
          model.name,
          integerGreaterThanZero(model.max_context_length),
        ]),
    );

    const textModels = response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.id,
        features: compactObject({
          attachment: hasAttachmentSource(model.input_modalities),
        }),
        limit: compactObject({ context: contextByTextModel.get(model.id) }),
        pricing: model.pricing
          ? compactObject({
              input: nonNegativeNumber(model.pricing.input_per_mtok_usd),
              output: nonNegativeNumber(model.pricing.output_per_mtok_usd),
            })
          : undefined,
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: ["text" as const],
        }),
      }),
    );
    const mediaModels = status
      .map(buildMediaModel)
      .filter((model) => model !== undefined);

    return [...textModels, ...mediaModels];
  },
};
