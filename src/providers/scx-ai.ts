import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.object({
  type: z.string(),
  unit: z.string().optional(),
  cost_usd: z.string(),
});

const modalitySchema = z.object({
  type: z.string(),
  supported_inputs: z
    .object({
      max_context_length: z.object({ value: z.number() }).optional(),
    })
    .optional(),
  max_length: z.object({ value: z.number() }).optional(),
  supported_parameters: z.record(z.string(), z.unknown()).optional(),
  pricing: z.array(priceSchema).optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  created: z.number().nullish(),
  hugging_face_id: z.string().nullish(),
  input_modalities: z.array(modalitySchema),
  output_modalities: z.array(modalitySchema),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const placeholderTimestampMultiple = 1_000_000;

type ApiModality = z.infer<typeof modalitySchema>;

function tokenPrice(modalities: readonly ApiModality[], type: string) {
  const entry = modalities
    .find((modality) => modality.type === "text")
    ?.pricing?.find((price) => price.type === type && price.unit === "token");

  return pricePerMillion(entry?.cost_usd);
}

function releaseDate(created: number | null | undefined) {
  return created && created % placeholderTimestampMultiple === 0
    ? undefined
    : timestampFromUnixSeconds(created);
}

function parseUsdPerMillion(cell: string | undefined) {
  const amount = cell?.match(/^US\$([\d,]+(?:\.\d+)?) \/ 1M$/)?.[1];

  return amount
    ? new Decimal(amount.replaceAll(",", "")).toNumber()
    : undefined;
}

function parseListPrices(html: string) {
  const prices = new Map<string, ModelRecord["pricing"]>();

  for (const [, row = ""] of html.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)) {
    const id = row.match(/<span class="[^"]*font-medium[^"]*">([^<]+)</)?.[1];
    const [, input, cacheRead, output] = [
      ...row.matchAll(/<td[^>]*>(.*?)<\/td>/gs),
    ].map(([, cell = ""]) => cell.replace(/<[^>]*>/g, "").trim());
    const inputPrice = parseUsdPerMillion(input);
    const outputPrice = parseUsdPerMillion(output);

    if (id && inputPrice !== undefined && outputPrice !== undefined) {
      prices.set(
        id,
        compactObject({
          input: inputPrice,
          output: outputPrice,
          cache_read: parseUsdPerMillion(cacheRead),
        }),
      );
    }
  }

  if (prices.size === 0) {
    throw new Error("SCX.ai pricing page returned no USD token prices");
  }

  return prices;
}

export const scxAiProvider: ProviderDefinition = {
  name: "scx-ai",
  outputDirectory: "data/providers/scx-ai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.scx.ai/v1/models", {
      schema: responseSchema,
      label: "SCX.ai API error",
    });

    progress?.tick(`api.scx.ai/v1/models (${response.data.length})`, true);

    const listPrices = parseListPrices(
      await fetchText("https://scx.ai/pricing", {
        label: "SCX.ai pricing page error",
      }),
    );

    if (!response.data.some((model) => listPrices.has(model.id))) {
      throw new Error("SCX.ai pricing page matched no API models");
    }

    progress?.tick(`scx.ai/pricing (${listPrices.size})`, true);

    return response.data.map((model) => {
      const inputModalities = model.input_modalities;
      const inputTypes = inputModalities.map((entry) => entry.type);
      const outputTypes = model.output_modalities.map((entry) => entry.type);
      const textOutput = model.output_modalities.find(
        (entry) => entry.type === "text",
      );
      const parameters = textOutput?.supported_parameters;
      const context = inputModalities.find((entry) => entry.type === "text")
        ?.supported_inputs?.max_context_length?.value;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        release_date: releaseDate(model.created),
        open_weights: model.hugging_face_id ? true : undefined,
        features: parameters
          ? compactObject({
              attachment: hasAttachmentSource(inputTypes) ?? false,
              reasoning: "reasoning" in parameters,
              tool_call: "tools" in parameters,
              structured_output:
                "structured_outputs" in parameters ||
                "response_format" in parameters ||
                undefined,
              temperature: "temperature" in parameters,
            })
          : undefined,
        pricing:
          listPrices.get(model.id) ??
          compactObject({
            input: tokenPrice(inputModalities, "prompt"),
            output: tokenPrice(model.output_modalities, "completion"),
            cache_read: tokenPrice(inputModalities, "cached_prompt"),
          }),
        limit: compactObject({
          context: integerGreaterThanZero(context),
          output: integerGreaterThanZero(textOutput?.max_length?.value),
        }),
        modalities: compactObject({
          input: filterModalities(inputTypes),
          output: filterModalities(outputTypes),
        }),
      });
    });
  },
};
