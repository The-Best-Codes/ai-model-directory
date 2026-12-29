import { z } from "zod";

import { markdownTables, parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText, withBearerToken } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  max_completion_tokens: z.number().nullish(),
  context_length: z.number().nullish(),
  functionality: z
    .object({
      tool_call: z.boolean().optional(),
      structured_output: z.boolean().optional(),
    })
    .nullish(),
  pricing: z
    .object({
      input: z.union([z.string(), z.number()]).nullish(),
      output: z.union([z.string(), z.number()]).nullish(),
      input_cache_read: z.union([z.string(), z.number()]).nullish(),
    })
    .nullish(),
  created: z.number(),
  reasoning: z.boolean().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  default_params: z.record(z.string(), z.unknown()).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const hubModelSchema = z.object({
  id: z.string(),
  private: z.boolean(),
  tags: z.array(z.string()),
});

const modelGuidesUrl = "https://friendli.ai/docs/examples/models/overview.md";

async function fetchOptionalText(url: string): Promise<string> {
  return fetchText(url, { label: "Friendli docs error" }).catch(() => "");
}

function parseMaxOutput(guide: string): [string, number] | undefined {
  const properties = new Map(
    markdownTables(guide)
      .flat()
      .map(([property, value]) => [property, value]),
  );
  const id = properties.get("Model ID");
  const maxOutput = parseScaledNumber(properties.get("Max Output") ?? "");

  return id && maxOutput ? [id, maxOutput] : undefined;
}

async function fetchDocumentedMaxOutputs(): Promise<Map<string, number>> {
  const overview = await fetchOptionalText(modelGuidesUrl);
  const guideUrls = new Set(
    overview.match(
      /https:\/\/friendli\.ai\/docs\/examples\/models\/[a-z0-9-]+\/overview\.md/g,
    ),
  );
  const guides = await Promise.all([...guideUrls].map(fetchOptionalText));

  return new Map(
    guides.map(parseMaxOutput).filter((entry) => entry !== undefined),
  );
}

async function fetchOpenWeights(id: string): Promise<true | undefined> {
  const hubModel = await fetchJson(`https://huggingface.co/api/models/${id}`, {
    schema: hubModelSchema,
    label: `Hugging Face model error (${id})`,
  }).catch(() => undefined);

  return hubModel?.id === id &&
    !hubModel.private &&
    hubModel.tags.includes("safetensors")
    ? true
    : undefined;
}

function outputLimit(
  model: z.infer<typeof apiModelSchema>,
  documentedMaxOutput: number | undefined,
): number | undefined {
  return (
    documentedMaxOutput ??
    (model.max_completion_tokens === model.context_length
      ? undefined
      : integerGreaterThanZero(model.max_completion_tokens))
  );
}

export const friendliProvider: ProviderDefinition = {
  name: "friendli",
  outputDirectory: "data/providers/friendli/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson(
      "https://api.friendli.ai/serverless/v1/models",
      {
        schema: responseSchema,
        headers: withBearerToken(process.env.FRIENDLI_TOKEN),
        label: "Friendli API error",
      },
    );

    progress?.tick(
      `api.friendli.ai/serverless/v1/models (${response.data.length})`,
      true,
    );

    const maxOutputs = await fetchDocumentedMaxOutputs();

    progress?.tick(
      `friendli.ai/docs/examples/models (${maxOutputs.size})`,
      maxOutputs.size > 0,
    );

    const openWeights = new Map(
      await Promise.all(
        response.data.map(
          async ({ id }) => [id, await fetchOpenWeights(id)] as const,
        ),
      ),
    );

    progress?.tick("huggingface.co/api/models", true);

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.name,
        release_date: timestampFromUnixSeconds(model.created),
        open_weights: openWeights.get(model.id),
        features: compactObject({
          attachment: hasAttachmentSource(model.input_modalities),
          reasoning: model.reasoning ?? undefined,
          tool_call: model.functionality?.tool_call,
          structured_output: model.functionality?.structured_output,
          temperature:
            model.default_params && "temperature" in model.default_params
              ? true
              : undefined,
        }),
        pricing: compactObject({
          input: pricePerMillion(model.pricing?.input),
          output: pricePerMillion(model.pricing?.output),
          cache_read: pricePerMillion(model.pricing?.input_cache_read),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: outputLimit(model, maxOutputs.get(model.id)),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: filterModalities(model.output_modalities),
        }),
      }),
    );
  },
};
