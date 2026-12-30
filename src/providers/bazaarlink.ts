import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAttachmentSupport,
  parseCommaSet,
} from "./helpers.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.union([z.string(), z.number()]).nullish();

const responseSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string(),
        aliases: z.array(z.string()).nullish(),
        name: z.string(),
        context_length: z.number().nullish(),
        max_completion_tokens: z.number().nullish(),
        knowledge_cutoff: z.string().nullish(),
        architecture: z.object({
          input_modalities: z.array(z.string()).optional(),
          output_modalities: z.array(z.string()).optional(),
        }),
        reasoning: z
          .object({
            mandatory: z.boolean().optional(),
            default_enabled: z.boolean().optional(),
            supported_efforts: z.array(z.string()).optional(),
          })
          .optional(),
        pricing: z.object({
          prompt: priceSchema,
          completion: priceSchema,
          input_cache_read: priceSchema,
          input_cache_write: priceSchema,
          image_output: priceSchema,
          character: priceSchema,
          second: priceSchema,
          image: priceSchema,
          search: priceSchema,
          request: priceSchema,
        }),
      }),
    )
    .min(1),
});

const catalogSchema = z.object({
  models: z
    .array(
      z.object({
        id: z.string(),
        releasedAt: z.string().nullish(),
        supportedParameters: z.string().nullish(),
      }),
    )
    .min(1),
});

type ApiModel = z.infer<typeof responseSchema>["data"][number];

const schemaModalities = new Map([
  ["speech", "audio"],
  ["transcription", "text"],
]);

function tokenPricing(
  { pricing }: ApiModel,
  output: ModelModality[] | undefined,
): ModelRecord["pricing"] {
  const isBilledPerUnit = [
    pricing.character,
    pricing.second,
    pricing.image,
    pricing.search,
    pricing.request,
  ].some((price) => price !== undefined && price !== null);

  if (isBilledPerUnit || output?.includes("video")) {
    return undefined;
  }

  const outputsOnlyImages =
    output?.includes("image") && !output.includes("text");

  return compactObject({
    input: pricePerMillion(pricing.prompt),
    output: pricePerMillion(
      outputsOnlyImages ? pricing.image_output : pricing.completion,
    ),
    cache_read: pricePerMillion(pricing.input_cache_read),
    cache_write: pricePerMillion(pricing.input_cache_write),
  });
}

function statedOutputLimit(
  maxOutput: number | null | undefined,
  context: number | undefined,
): number | undefined {
  const output = integerGreaterThanZero(maxOutput);
  const isPlaceholder =
    output !== undefined &&
    context !== undefined &&
    new Decimal(context).mul(0.9).floor().lte(output);

  return isPlaceholder ? undefined : output;
}

export const bazaarlinkProvider: ProviderDefinition = {
  name: "bazaarlink",
  outputDirectory: "data/providers/bazaarlink/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);
    const response = await fetchJson(
      "https://api.bazaarlink.ai/v1/models?output_modalities=all",
      {
        schema: responseSchema,
        label: "bazaarlink models API error",
      },
    );
    progress?.tick(
      `https://api.bazaarlink.ai/v1/models?output_modalities=all (${response.data.length})`,
      true,
    );

    const catalog = await fetchJson("https://bazaarlink.ai/api/models", {
      schema: catalogSchema,
      label: "bazaarlink website catalog error",
    });
    progress?.tick(
      `https://bazaarlink.ai/api/models (${catalog.models.length})`,
      true,
    );
    const catalogById = new Map(
      catalog.models.map((model) => [model.id, model]),
    );

    return response.data.map((model) => {
      const input = filterModalities(model.architecture.input_modalities);
      const output = filterModalities(
        model.architecture.output_modalities?.map(
          (modality) => schemaModalities.get(modality) ?? modality,
        ),
      );
      const context = integerGreaterThanZero(model.context_length);
      const catalogModel = [model.id, ...(model.aliases ?? [])]
        .map((id) => catalogById.get(id))
        .find((entry) => entry !== undefined);
      const parameters = parseCommaSet(catalogModel?.supportedParameters);
      return compactObject({
        id: model.id,
        name: model.name,
        knowledge_cutoff: timestampFromDateInput(model.knowledge_cutoff),
        release_date: timestampFromDateInput(catalogModel?.releasedAt),
        limit: compactObject({
          context,
          output: output?.includes("text")
            ? statedOutputLimit(model.max_completion_tokens, context)
            : undefined,
        }),
        modalities: compactObject({ input, output }),
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning:
            model.reasoning || parameters.has("reasoning") ? true : undefined,
          tool_call: parameters.has("tools") ? true : undefined,
        }),
        pricing: tokenPricing(model, output),
      });
    });
  },
};
