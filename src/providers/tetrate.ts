import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const placeholderOutputShare = new Decimal("0.9");

const priceSchema = z.coerce.number().nullish();
const modalityListSchema = z.array(z.string()).nullish();

const apiModelSchema = z.object({
  model: z.string(),
  displayName: z.string().nullish(),
  inputTokensPricePer1M: priceSchema,
  outputTokensPricePer1M: priceSchema,
  cachedTokensPricePer1M: priceSchema,
  cachingTokensPricePer1M: priceSchema,
  additionalPricePer1M: z
    .object({
      rates: z.object({ audio_input: priceSchema }).nullish(),
    })
    .nullish(),
  contextWindow: z.number().nullish(),
  capabilities: z.array(z.string()).nullish(),
  modalities: z
    .object({ input: modalityListSchema, output: modalityListSchema })
    .nullish(),
  limits: z
    .object({
      max_input_tokens: z.number().nullish(),
      max_output_tokens: z.number().nullish(),
    })
    .nullish(),
  metadata: z
    .object({
      release_date: z.string().nullish(),
      knowledge_cutoff: z.string().nullish(),
    })
    .nullish(),
});

const responseSchema = z.object({
  models: z.array(apiModelSchema).min(1),
  totalCount: z.number(),
});

type ApiModel = z.infer<typeof apiModelSchema>;

function parseModalities(values: string[] | null | undefined) {
  return filterModalities(
    values?.map((value) => (value === "document" ? "file" : value)),
  );
}

function outputLimit(model: ApiModel) {
  const context = integerGreaterThanZero(model.contextWindow);
  const output = integerGreaterThanZero(model.limits?.max_output_tokens);
  const isPlaceholder =
    context !== undefined &&
    output !== undefined &&
    placeholderOutputShare.mul(context).floor().lte(output);

  return isPlaceholder ? undefined : output;
}

export const tetrateProvider: ProviderDefinition = {
  name: "tetrate",
  outputDirectory: "data/providers/tetrate/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const { models, totalCount } = await fetchJson(
      "https://router.tetrate.ai/api/public/models?limit=1000",
      { schema: responseSchema, label: "Tetrate public catalog error" },
    );

    if (models.length < totalCount) {
      throw new Error(
        `Tetrate public catalog returned ${models.length} of ${totalCount} models`,
      );
    }

    progress?.tick(
      `router.tetrate.ai/api/public/models (${models.length})`,
      true,
    );

    return models.map((model) => {
      const capabilities = model.capabilities?.length
        ? new Set(model.capabilities)
        : undefined;
      const input = parseModalities(model.modalities?.input);

      return compactObject({
        id: model.model,
        name: model.displayName || model.model,
        knowledge_cutoff: timestampFromDateInput(
          model.metadata?.knowledge_cutoff,
        ),
        release_date: timestampFromDateInput(model.metadata?.release_date),
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: capabilities?.has("reasoning"),
          structured_output: capabilities?.has("structured_outputs"),
          tool_call: capabilities?.has("tool_choice"),
        }),
        pricing: compactObject({
          input: nonNegativeNumber(model.inputTokensPricePer1M),
          output: nonNegativeNumber(model.outputTokensPricePer1M),
          cache_read: nonNegativeNumber(model.cachedTokensPricePer1M),
          cache_write: nonNegativeNumber(model.cachingTokensPricePer1M),
          input_audio: nonNegativeNumber(
            model.additionalPricePer1M?.rates?.audio_input,
          ),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.contextWindow),
          input: integerGreaterThanZero(model.limits?.max_input_tokens),
          output: outputLimit(model),
        }),
        modalities: compactObject({
          input,
          output: parseModalities(model.modalities?.output),
        }),
      });
    });
  },
};
