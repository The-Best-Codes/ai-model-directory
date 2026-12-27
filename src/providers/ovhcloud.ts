import { z } from "zod";

import { fetchJson, withBearerToken } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { filterModalities, hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number(),
  pricing: z
    .object({
      prompt: z.union([z.string(), z.number()]).nullish(),
      completion: z.union([z.string(), z.number()]).nullish(),
      input_cache_reads: z.union([z.string(), z.number()]).nullish(),
      input_cache_writes: z.union([z.string(), z.number()]).nullish(),
      image: z.union([z.string(), z.number()]).nullish(),
    })
    .optional(),
  context_length: z.number().nullish(),
  max_completion_tokens: z.number().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const catalogModelSchema = z.object({
  name: z.string(),
  metadata: z
    .object({
      model_specs: z
        .object({
          capabilities: z
            .object({
              function_calling: z.boolean().nullish(),
              reasoning: z.boolean().nullish(),
              response_format: z.array(z.string()).nullish(),
              input_modality: z.array(z.string()).nullish(),
              output_modality: z.array(z.string()).nullish(),
              supported_sampling_parameters: z.array(z.string()).nullish(),
            })
            .nullish(),
        })
        .nullish(),
      publishing_information: z
        .object({
          knowledge_cutoff: z.string().nullish(),
          licence_name: z.string().nullish(),
          model_publication_date: z.string().nullish(),
          source: z.string().nullish(),
        })
        .nullish(),
      usage_information: z
        .object({
          pricing: z
            .array(z.object({ price: z.number(), price_unit: z.string() }))
            .nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

const catalogResponseSchema = z.array(catalogModelSchema).min(1);

type CatalogMetadata = NonNullable<
  z.infer<typeof catalogModelSchema>["metadata"]
>;

function timestampFromCatalogDate(
  value: string | null | undefined,
): string | undefined {
  const match = value?.match(/^(\d{2})\/(0[1-9]|1[0-2])\/(\d{4})$/);

  if (!match) {
    return undefined;
  }

  const [day, month, year] = match.slice(1).map(Number) as [
    number,
    number,
    number,
  ];
  const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  return timestampFromDateInput(
    new Date(Date.UTC(year, month - 1, Math.min(day, lastDayOfMonth))),
  );
}

function hasOpenWeights(
  publishing: CatalogMetadata["publishing_information"],
): boolean | undefined {
  if (publishing?.source === "huggingface") {
    return true;
  }

  return publishing?.licence_name?.startsWith("Proprietary")
    ? false
    : undefined;
}

function isFreeOrBilledByToken(metadata: CatalogMetadata | undefined): boolean {
  const prices = metadata?.usage_information?.pricing ?? [];

  return prices.every(
    ({ price, price_unit }) => price === 0 || price_unit.endsWith("_tokens"),
  );
}

function normalizeModalities(
  values: readonly string[] | null | undefined,
): ModelModality[] | undefined {
  return filterModalities(
    values?.map((value) => (value === "sound" ? "audio" : value)),
  );
}

export const ovhcloudProvider: ProviderDefinition = {
  name: "ovhcloud",
  outputDirectory: "data/providers/ovhcloud/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(
      "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/models",
      {
        schema: responseSchema,
        headers: withBearerToken(process.env.OVHCLOUD_API_KEY),
        label: "OVHcloud API error",
      },
    );

    progress?.tick(
      `oai.endpoints.kepler.ai.cloud.ovh.net/v1/models (${response.data.length})`,
      true,
    );

    const catalog = await fetchJson(
      "https://catalog.endpoints.ai.ovh.net/rest/v1/models_v2?select=name,metadata",
      {
        schema: catalogResponseSchema,
        label: "OVHcloud catalog error",
      },
    );
    const metadataByName = new Map(
      catalog.map((entry) => [entry.name, entry.metadata ?? undefined]),
    );

    progress?.tick(
      `catalog.endpoints.ai.ovh.net/rest/v1/models_v2 (${catalog.length})`,
      true,
    );

    return response.data.map((model) => {
      const imagePrice = pricePerMillion(model.pricing?.image);
      const metadata = metadataByName.get(model.id);
      const capabilities = metadata?.model_specs?.capabilities;
      const publishing = metadata?.publishing_information;
      const input = normalizeModalities(capabilities?.input_modality);
      const output = normalizeModalities(capabilities?.output_modality);

      return compactObject({
        id: model.id,
        name: model.id,
        knowledge_cutoff: timestampFromCatalogDate(
          publishing?.knowledge_cutoff,
        ),
        release_date:
          timestampFromCatalogDate(publishing?.model_publication_date) ??
          timestampFromUnixSeconds(model.created),
        open_weights: hasOpenWeights(publishing),
        features: compactObject({
          attachment: input
            ? input.some((entry) => entry !== "text")
            : imagePrice !== undefined && imagePrice > 0
              ? true
              : undefined,
          reasoning: capabilities?.reasoning ?? undefined,
          tool_call: capabilities?.function_calling ?? undefined,
          structured_output: capabilities?.response_format?.length
            ? hasAnyString(capabilities.response_format, "json_schema")
            : undefined,
          temperature: capabilities?.supported_sampling_parameters?.length
            ? hasAnyString(
                capabilities.supported_sampling_parameters,
                "temperature",
              )
            : undefined,
        }),
        pricing: isFreeOrBilledByToken(metadata)
          ? compactObject({
              input: pricePerMillion(model.pricing?.prompt),
              output: pricePerMillion(model.pricing?.completion),
              cache_read:
                pricePerMillion(model.pricing?.input_cache_reads) || undefined,
              cache_write:
                pricePerMillion(model.pricing?.input_cache_writes) || undefined,
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_completion_tokens),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
