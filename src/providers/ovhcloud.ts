import { z } from "zod";

import { fetchJson, withBearerToken } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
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

const responseSchema = z.object({ data: z.array(apiModelSchema) });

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
            })
            .nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

const catalogResponseSchema = z.array(catalogModelSchema);

type CatalogCapabilities = NonNullable<
  NonNullable<
    NonNullable<z.infer<typeof catalogModelSchema>["metadata"]>["model_specs"]
  >["capabilities"]
>;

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
    ).catch(() => []);
    const capabilitiesByName = new Map<string, CatalogCapabilities>();

    for (const entry of catalog) {
      const capabilities = entry.metadata?.model_specs?.capabilities;

      if (capabilities) {
        capabilitiesByName.set(entry.name, capabilities);
      }
    }

    progress?.tick(
      `catalog.endpoints.ai.ovh.net/rest/v1/models_v2 (${catalog.length})`,
      catalog.length > 0,
    );

    return response.data.map((model) => {
      const imagePrice = pricePerMillion(model.pricing?.image);
      const capabilities = capabilitiesByName.get(model.id);
      const input = normalizeModalities(capabilities?.input_modality);
      const output = normalizeModalities(capabilities?.output_modality);

      return compactObject({
        id: model.id,
        name: model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: compactObject({
          attachment: input
            ? input.some((entry) => entry !== "text")
            : imagePrice !== undefined && imagePrice > 0
              ? true
              : undefined,
          reasoning: capabilities?.reasoning ?? undefined,
          tool_call: capabilities?.function_calling ?? undefined,
          structured_output: capabilities?.response_format
            ? hasAnyString(capabilities.response_format, "json_schema")
            : undefined,
        }),
        pricing: compactObject({
          input: pricePerMillion(model.pricing?.prompt),
          output: pricePerMillion(model.pricing?.completion),
          cache_read: pricePerMillion(model.pricing?.input_cache_reads),
          cache_write: pricePerMillion(model.pricing?.input_cache_writes),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_completion_tokens),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
