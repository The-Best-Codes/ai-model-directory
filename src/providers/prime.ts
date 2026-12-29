import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  applyExtendsOmit,
  integerGreaterThanZero,
  mergeModelSources,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelRecord } from "../schema.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number().nullish(),
  display_name: z.string().nullish(),
  hugging_face_id: z.string().nullish(),
  serving: z.string().optional(),
  pricing: z
    .object({
      input_usd_per_mtok: z.number().nullish(),
      output_usd_per_mtok: z.number().nullish(),
      cache_read_usd_per_mtok: z.number().nullish(),
      cache_write_usd_per_mtok: z.number().nullish(),
    })
    .nullish(),
  specs: z
    .object({
      context_window: z.number().nullish(),
      max_output_tokens: z.number().nullish(),
      modalities: z
        .object({
          input: z.array(z.string()).optional(),
          output: z.array(z.string()).optional(),
        })
        .nullish(),
      supports_reasoning: z.boolean().nullish(),
    })
    .nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  supported_features: z.array(z.string()).nullish(),
  reasoning: z
    .object({ supported_efforts: z.array(z.string()).nullish() })
    .nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const vendorPrefixPattern = /^[^:]+:\s*/;

function statedOutputLimit(
  maxOutput: number | null | undefined,
  context: number | null | undefined,
): number | undefined {
  return maxOutput === context ? undefined : integerGreaterThanZero(maxOutput);
}

export const primeProvider: ProviderDefinition = {
  name: "prime",
  outputDirectory: "data/providers/prime/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(
      "https://api.pinference.ai/api/v1/models",
      {
        schema: responseSchema,
        label: "Prime Intellect API error",
      },
    );

    progress?.tick(
      `api.pinference.ai/api/v1/models (${response.data.length})`,
      true,
    );

    const openrouterModels = await openrouterProvider.fetchModels();
    const openrouterById = new Map<string, ModelRecord>(
      openrouterModels.map((model) => [model.id, model]),
    );

    progress?.tick(
      `openrouter.ai/api/v1/models (${openrouterModels.length})`,
      true,
    );

    return response.data.map((model) => {
      const specs = model.specs;
      const outputModalities = specs?.modalities?.output;
      const isTranscription = hasAnyString(outputModalities, "transcription");
      const parameters = model.supported_parameters?.length
        ? model.supported_parameters
        : undefined;
      const supportedFeatures = model.supported_features;
      const openrouterModel = openrouterById.get(model.id);

      const record: ModelRecord = compactObject({
        id: model.id,
        name: model.display_name ?? undefined,
        release_date:
          model.serving === "hosted" && hasAnyString(outputModalities, "text")
            ? timestampFromUnixSeconds(model.created)
            : undefined,
        open_weights: model.hugging_face_id ? true : undefined,
        features: compactObject({
          attachment: hasAttachmentSource(specs?.modalities?.input),
          reasoning:
            specs?.supports_reasoning ??
            (model.reasoning?.supported_efforts?.length ? true : undefined),
          tool_call: parameters
            ? hasAnyString(parameters, "tools", "tool_choice") ||
              hasAnyString(supportedFeatures, "tools")
            : undefined,
          structured_output: parameters
            ? hasAnyString(
                parameters,
                "structured_outputs",
                "response_format",
              ) ||
              hasAnyString(supportedFeatures, "structured_outputs", "json_mode")
            : undefined,
          temperature: parameters
            ? hasAnyString(parameters, "temperature")
            : undefined,
        }),
        pricing: isTranscription
          ? undefined
          : compactObject({
              input: nonNegativeNumber(model.pricing?.input_usd_per_mtok),
              output: nonNegativeNumber(model.pricing?.output_usd_per_mtok),
              cache_read: nonNegativeNumber(
                model.pricing?.cache_read_usd_per_mtok,
              ),
              cache_write: nonNegativeNumber(
                model.pricing?.cache_write_usd_per_mtok,
              ),
            }),
        limit: compactObject({
          context: integerGreaterThanZero(specs?.context_window),
          output: statedOutputLimit(
            specs?.max_output_tokens,
            specs?.context_window,
          ),
        }),
        modalities: compactObject({
          input: filterModalities(specs?.modalities?.input),
          output: filterModalities(
            isTranscription ? ["text"] : outputModalities,
          ),
        }),
      });
      const merged = mergeModelSources({
        api: record,
        extends: openrouterModel
          ? applyExtendsOmit(
              {
                ...openrouterModel,
                name: openrouterModel.name?.replace(vendorPrefixPattern, ""),
              },
              specs
                ? [
                    "name",
                    "release_date",
                    "features",
                    "pricing",
                    "limit",
                    "modalities",
                  ]
                : ["pricing", "release_date"],
            )
          : null,
      });

      return { ...merged, name: merged.name ?? model.id };
    });
  },
};
