import { z } from "zod";

import { markdownTables } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsDocsUrl =
  "https://docs.sambanova.ai/docs/en/models/sambacloud-models.md";

const functionCallingDocsUrl =
  "https://docs.sambanova.ai/docs/en/features/function-calling.md";

const apiModelSchema = z.object({
  id: z.string(),
  context_length: z.number().nullish(),
  max_completion_tokens: z.number().nullish(),
  pricing: z.object({
    prompt: z.string().nullish(),
    completion: z.string().nullish(),
    input_cache_read: z.string().nullish(),
    input_cache_write: z.string().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function positivePricePerMillion(value: string | null | undefined) {
  const price = pricePerMillion(value);

  return price === 0 ? undefined : price;
}

function outputLimit(
  maxCompletionTokens: number | null | undefined,
  contextLength: number | null | undefined,
) {
  return maxCompletionTokens === contextLength
    ? undefined
    : integerGreaterThanZero(maxCompletionTokens);
}

function parseInputModalities(text: string) {
  const table = markdownTables(text).find(
    ([header]) =>
      header?.includes("Model ID") && header.includes("Supported modalities"),
  );

  if (!table?.[0]) {
    throw new Error("SambaNova models table was not found");
  }

  const idColumn = table[0].indexOf("Model ID");
  const modalitiesColumn = table[0].indexOf("Supported modalities");

  return new Map(
    table
      .slice(1)
      .map((row) => [
        row[idColumn],
        filterModalities(row[modalitiesColumn]?.split(",")),
      ]),
  );
}

function parseOpenWeightModels(text: string) {
  return new Set(
    [
      ...text.matchAll(
        /^\|.*`([^`]+)`.*\]\(https:\/\/huggingface\.co\/[^)]+\)/gm,
      ),
    ].map((match) => match[1]),
  );
}

function parseToolCallModels(text: string) {
  const section = text.match(/^## Supported models\n([\s\S]*?)(?=^## )/m)?.[1];
  const ids = [...(section?.matchAll(/^\* `([^`]+)`/gm) ?? [])].map(
    (match) => match[1],
  );

  if (ids.length === 0) {
    throw new Error("SambaNova function calling models were not found");
  }

  return new Set(ids);
}

async function fetchOptionalDocs(url: string): Promise<string | undefined> {
  return fetchText(url, { label: "SambaNova docs error" }).catch(
    () => undefined,
  );
}

export const sambanovaProvider: ProviderDefinition = {
  name: "sambanova",
  outputDirectory: "data/providers/sambanova/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson("https://api.sambanova.ai/v1/models", {
      schema: responseSchema,
      label: "SambaNova API error",
    });

    if (response.data.length === 0) {
      throw new Error("SambaNova API returned no models");
    }

    progress?.tick(
      `api.sambanova.ai/v1/models (${response.data.length})`,
      true,
    );

    const [modelsDocs, functionCallingDocs] = await Promise.all([
      fetchOptionalDocs(modelsDocsUrl),
      fetchOptionalDocs(functionCallingDocsUrl),
    ]);
    const inputModalities = modelsDocs
      ? parseInputModalities(modelsDocs)
      : new Map<string | undefined, undefined>();
    const openWeightModels = parseOpenWeightModels(modelsDocs ?? "");

    progress?.tick(
      `docs.sambanova.ai/sambacloud-models (${inputModalities.size})`,
      modelsDocs !== undefined,
    );

    const toolCallModels = functionCallingDocs
      ? parseToolCallModels(functionCallingDocs)
      : new Set<string | undefined>();

    progress?.tick(
      `docs.sambanova.ai/function-calling (${toolCallModels.size})`,
      functionCallingDocs !== undefined,
    );

    return response.data.map((model) => {
      const input = inputModalities.get(model.id);
      const toolCall = toolCallModels.has(model.id) || undefined;

      return compactObject({
        id: model.id,
        name: model.id,
        open_weights: openWeightModels.has(model.id) || undefined,
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          tool_call: toolCall,
        }),
        pricing: compactObject({
          input: pricePerMillion(model.pricing.prompt),
          output: pricePerMillion(model.pricing.completion),
          cache_read: positivePricePerMillion(model.pricing.input_cache_read),
          cache_write: positivePricePerMillion(model.pricing.input_cache_write),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: outputLimit(
            model.max_completion_tokens,
            model.context_length,
          ),
        }),
        modalities: compactObject({
          input,
          output: toolCall ? ["text" as const] : undefined,
        }),
      });
    });
  },
};
