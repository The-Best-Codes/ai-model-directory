import * as cheerio from "cheerio";
import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { pricePerMillion } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const placeholderOutputShare = new Decimal("0.9");

const apiModelSchema = z.object({
  id: z.string(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).nullish(),
      output_modalities: z.array(z.string()).nullish(),
    })
    .nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  pricing: z.object({
    prompt: z.string(),
    completion: z.string(),
    input_cache_read: z.string().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

function parseModelNames(html: string): Map<string, string> {
  const $ = cheerio.load(html);
  const names = new Map(
    $('a[href^="/models/"][aria-label^="View "]')
      .toArray()
      .map((link) => [
        $(link).attr("href")!.replace("/models/", ""),
        $(link).attr("aria-label")!.replace("View ", "").trim(),
      ]),
  );

  if (names.size === 0) {
    throw new Error("Mixlayer models page listed no models");
  }

  return names;
}

function outputLimit(model: ApiModel): number | undefined {
  const { context_length: context, max_output_tokens: output } = model;

  if (!context || !output) return undefined;

  return placeholderOutputShare.mul(context).floor().lte(output)
    ? undefined
    : output;
}

function buildRecord(model: ApiModel, name: string | undefined): ModelRecord {
  const input = filterModalities(model.architecture?.input_modalities);
  const parameters = model.supported_parameters?.length
    ? model.supported_parameters
    : undefined;

  return compactObject({
    id: model.id,
    name,
    open_weights: true,
    limit: compactObject({
      context: model.context_length ?? undefined,
      output: outputLimit(model),
    }),
    modalities: compactObject({
      input,
      output: filterModalities(model.architecture?.output_modalities),
    }),
    features: compactObject({
      attachment: hasAttachmentSupport(input),
      reasoning: parameters?.includes("reasoning"),
      tool_call: parameters?.includes("tools"),
      structured_output: parameters?.includes("structured_outputs"),
      temperature: parameters?.includes("temperature"),
    }),
    pricing: compactObject({
      input: pricePerMillion(model.pricing.prompt),
      output: pricePerMillion(model.pricing.completion),
      cache_read: pricePerMillion(model.pricing.input_cache_read),
    }),
  });
}

export const mixlayerProvider: ProviderDefinition = {
  name: "mixlayer",
  outputDirectory: "data/providers/mixlayer/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);
    const response = await fetchJson("https://mixlayer.ai/v1/models", {
      schema: responseSchema,
      label: "Mixlayer models API error",
    });
    progress?.tick(`mixlayer.ai/v1/models (${response.data.length})`, true);
    const names = parseModelNames(
      await fetchText("https://www.mixlayer.com/models", {
        label: "Mixlayer models page error",
      }),
    );
    progress?.tick(`www.mixlayer.com/models (${names.size})`, true);

    return response.data.map((model) =>
      buildRecord(model, names.get(model.id)),
    );
  },
};
