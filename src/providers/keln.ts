import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelRecord } from "../schema.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  added: z.number().nullish(),
  context_length: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  pricing: z
    .object({
      prompt: z.string().nullish(),
      completion: z.string().nullish(),
      input_cache_read: z.string().nullish(),
    })
    .nullish(),
  reasoning: z.unknown().optional(),
  supported_parameters: z
    .object({
      input_references: z.object({ max: z.number().nullish() }).nullish(),
    })
    .nullish(),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const catalogLaunchTimestamp = 1_783_800_861;

const schemaModalities = new Map([
  ["speech", "audio"],
  ["transcription", "text"],
]);

function isChatModel(model: ApiModel): boolean {
  return hasAnyString(model.output_modalities, "text");
}

function inputModalities(model: ApiModel): string[] {
  const acceptsReferenceImages =
    (model.supported_parameters?.input_references?.max ?? 0) > 0;

  return [
    ...(model.input_modalities ?? []),
    ...(acceptsReferenceImages ? ["image"] : []),
  ];
}

function tokenPricing(model: ApiModel): ModelRecord["pricing"] {
  if (hasAnyString(model.output_modalities, "transcription")) {
    return undefined;
  }

  const completion = pricePerMillion(model.pricing?.completion);

  return compactObject({
    input: pricePerMillion(model.pricing?.prompt),
    output: hasAnyString(model.output_modalities, "image")
      ? undefined
      : completion,
    output_audio: hasAnyString(model.output_modalities, "speech")
      ? completion
      : undefined,
    cache_read: isChatModel(model)
      ? pricePerMillion(model.pricing?.input_cache_read)
      : undefined,
  });
}

export const kelnProvider: ProviderDefinition = {
  name: "keln",
  outputDirectory: "data/providers/keln/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.keln.ai/v1/models", {
      schema: responseSchema,
      label: "Keln API error",
    });

    progress?.tick(`api.keln.ai/v1/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const chat = isChatModel(model);
      const input = inputModalities(model);

      return compactObject({
        id: model.id,
        name: model.id,
        release_date:
          model.added === catalogLaunchTimestamp
            ? undefined
            : timestampFromUnixSeconds(model.added),
        features: compactObject({
          attachment: hasAttachmentSource(input),
          reasoning: chat ? model.reasoning != null : undefined,
          tool_call: chat || undefined,
          structured_output: chat || undefined,
        }),
        pricing: tokenPricing(model),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
        }),
        modalities: compactObject({
          input: filterModalities(input),
          output: filterModalities(
            model.output_modalities?.map(
              (modality) => schemaModalities.get(modality) ?? modality,
            ),
          ),
        }),
      });
    });
  },
};
