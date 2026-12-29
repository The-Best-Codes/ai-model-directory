import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const placeholderOutputShare = new Decimal("0.9");
const bulkImportSize = 5;

type Listing = {
  path: string;
  datesReleases?: boolean;
  input?: string[];
  output?: string[];
};

const listings: Listing[] = [
  { path: "models", datesReleases: true },
  { path: "embeddings/models", output: [] },
  { path: "moderations/models", output: [] },
  { path: "rerank/models", output: [] },
  { path: "alpha/decisions/models" },
  { path: "images/models", datesReleases: true },
  { path: "videos/models", output: ["video"] },
  { path: "audio/speech/models", output: ["audio"] },
  {
    path: "audio/transcriptions/models",
    input: ["audio"],
    output: ["text"],
  },
];

const apiModelSchema = z.object({
  id: z.string(),
  owned_by: z.string().optional(),
  model_name: z.string().optional(),
  created: z.number().optional(),
  context_length: z.number().nullish(),
  max_input_tokens: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  open_weights: z.boolean().nullish(),
  knowledge_cutoff: z.string().nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  alias_of: z.string().nullish(),
  service_tiers: z.array(z.object({ served_as: z.string() })).nullish(),
  capabilities: z
    .object({
      input_modalities: z.array(z.string()).optional(),
      output_modalities: z.array(z.string()).optional(),
      supports_reasoning: z.boolean().optional(),
      supports_function_calling: z.boolean().optional(),
      supports_response_schema: z.boolean().optional(),
    })
    .nullish(),
  pricing: z
    .object({
      input_cost_per_token: z.number().optional(),
      output_cost_per_token: z.number().optional(),
      output_cost_per_reasoning_token: z.number().optional(),
      cache_read_input_token_cost: z.number().optional(),
      cache_creation_input_token_cost: z.number().optional(),
      input_cost_per_audio_token: z.number().optional(),
      output_cost_per_audio_token: z.number().optional(),
    })
    .nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

function serviceTierModelIds(models: ApiModel[]): Set<string> {
  return new Set(
    models
      .filter((model) => !model.alias_of)
      .flatMap((model) => {
        const baseId = model.id.replace(/@[a-z]+$/, "");

        return (model.service_tiers ?? [])
          .map((tier) => tier.served_as)
          .filter((id) => id !== model.id && id !== baseId);
      }),
  );
}

function importKey(model: ApiModel): string {
  return `${model.owned_by}:${model.created}`;
}

function bulkImportKeys(models: ApiModel[]): Set<string> {
  const names = new Map<string, Set<string>>();

  for (const model of models) {
    const key = importKey(model);
    names.set(
      key,
      (names.get(key) ?? new Set()).add(model.model_name ?? model.id),
    );
  }

  return new Set(
    [...names]
      .filter(([, group]) => group.size >= bulkImportSize)
      .map(([key]) => key),
  );
}

function outputLimit(model: ApiModel): number | undefined {
  const output = integerGreaterThanZero(model.max_output_tokens);

  if (output === undefined || !model.context_length) {
    return output;
  }

  return new Decimal(model.context_length)
    .mul(placeholderOutputShare)
    .floor()
    .lte(output)
    ? undefined
    : output;
}

export const edenaiProvider: ProviderDefinition = {
  name: "edenai",
  outputDirectory: "data/providers/edenai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", listings.length);

    const responses = await Promise.all(
      listings.map(async (listing) => {
        const { data } = await fetchJson(
          `https://api.edenai.run/v3/${listing.path}?view=endpoints`,
          {
            schema: responseSchema,
            label: `Eden AI ${listing.path} API error`,
          },
        );

        progress?.tick(
          `api.edenai.run/v3/${listing.path} (${data.length})`,
          true,
        );

        return data.map((model) => ({ listing, model }));
      }),
    );

    const entries = responses.flat();
    const models = entries.map((entry) => entry.model);
    const tierIds = serviceTierModelIds(models);
    const bulkImports = bulkImportKeys(models);
    const uniqueEntries = new Map<string, (typeof entries)[number]>();

    for (const entry of entries) {
      if (!tierIds.has(entry.model.id) && !uniqueEntries.has(entry.model.id)) {
        uniqueEntries.set(entry.model.id, entry);
      }
    }

    return [...uniqueEntries.values()].map(({ listing, model }) => {
      const capabilities = model.capabilities;
      const input = listing.input ?? capabilities?.input_modalities;
      const output = listing.output ?? capabilities?.output_modalities;
      const pricing = model.pricing;

      return compactObject({
        id: model.id,
        name: model.id,
        release_date:
          listing.datesReleases && !bulkImports.has(importKey(model))
            ? timestampFromUnixSeconds(model.created)
            : undefined,
        knowledge_cutoff: timestampFromDateInput(model.knowledge_cutoff, {
          rejectEpoch: true,
        }),
        open_weights: model.open_weights ?? undefined,
        features: compactObject({
          attachment: hasAttachmentSource(input),
          reasoning: capabilities?.supports_reasoning,
          tool_call: capabilities?.supports_function_calling,
          structured_output: capabilities?.supports_response_schema,
          temperature: model.supported_parameters?.includes("temperature"),
        }),
        pricing: compactObject({
          input: pricePerMillion(pricing?.input_cost_per_token),
          output: pricePerMillion(pricing?.output_cost_per_token),
          reasoning: pricePerMillion(pricing?.output_cost_per_reasoning_token),
          cache_read: pricePerMillion(pricing?.cache_read_input_token_cost),
          cache_write: pricePerMillion(
            pricing?.cache_creation_input_token_cost,
          ),
          input_audio: pricePerMillion(pricing?.input_cost_per_audio_token),
          output_audio: pricePerMillion(pricing?.output_cost_per_audio_token),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          input: integerGreaterThanZero(model.max_input_tokens),
          output: outputLimit(model),
        }),
        modalities: compactObject({
          input: filterModalities(input),
          output: filterModalities(output),
        }),
      });
    });
  },
};
