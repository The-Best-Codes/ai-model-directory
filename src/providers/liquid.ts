import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAnyString, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.object({
  billable: z.string(),
  unit: z.string(),
  usd: z.number(),
});

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number().nullish(),
  match_type: z.string(),
  modality: z.string(),
  context_length: z.number().nullish(),
  max_input_tokens: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  pricing: z.array(priceSchema).nullish(),
  supported_parameters: z.array(z.string()).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;

function tokenPrice(model: ApiModel, billable: string) {
  const entry = model.pricing?.find(
    (price) => price.billable === billable && price.unit === "mtok",
  );

  return nonNegativeNumber(entry?.usd);
}

function inputModalities(model: ApiModel): ModelModality[] {
  const parameters = model.supported_parameters;

  return [
    "text",
    ...(hasAnyString(parameters, "input.image") ? (["image"] as const) : []),
    ...(hasAnyString(parameters, "input.audio") ? (["audio"] as const) : []),
    ...(hasAnyString(parameters, "input.video") ? (["video"] as const) : []),
    ...(hasAnyString(parameters, "input.file") ? (["file"] as const) : []),
  ];
}

function modalitiesFor(model: ApiModel) {
  switch (model.modality) {
    case "text":
      return {
        input: inputModalities(model),
        output: [
          "text" as const,
          ...(hasAnyString(model.supported_parameters, "output.audio")
            ? (["audio"] as const)
            : []),
        ],
      };
    case "embedding":
      return { input: ["text" as const] };
    case "image":
      return { input: ["text" as const], output: ["image" as const] };
    case "video":
      return { input: ["text" as const], output: ["video" as const] };
    case "transcription":
      return { input: ["audio" as const], output: ["text" as const] };
    case "speech":
      return { input: ["text" as const], output: ["audio" as const] };
    default:
      return undefined;
  }
}

export const liquidProvider: ProviderDefinition = {
  name: "liquid",
  outputDirectory: "data/providers/liquid/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://router.inference.ai.exchange/v1/models",
      { schema: responseSchema, label: "Architect Inference API error" },
    );

    const models = response.data.filter(
      (model) => model.match_type === "exact",
    );

    progress?.tick(
      `router.inference.ai.exchange/v1/models (${models.length})`,
      true,
    );

    return models.map((model) => {
      const modalities = modalitiesFor(model);
      const isText = model.modality === "text";

      return compactObject({
        id: model.id,
        name: model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: isText
          ? compactObject({
              attachment: hasAttachmentSupport(modalities?.input),
              reasoning:
                model.id.endsWith(":thinking") ||
                hasAnyString(
                  model.supported_parameters,
                  "reasoning.budget_tokens",
                ) ||
                undefined,
              tool_call: hasAnyString(model.supported_parameters, "tools"),
              structured_output: hasAnyString(
                model.supported_parameters,
                "response_format.json_schema",
              ),
            })
          : undefined,
        pricing: compactObject({
          input: tokenPrice(model, "input.text"),
          output: tokenPrice(model, "output.text"),
          cache_read: tokenPrice(model, "cache.read"),
          cache_write: tokenPrice(model, "cache.write.short"),
          output_audio: tokenPrice(model, "output.audio"),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          input: integerGreaterThanZero(model.max_input_tokens),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities,
      });
    });
  },
};
