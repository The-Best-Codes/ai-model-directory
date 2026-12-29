import { load } from "cheerio";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  label: z.string().nullish(),
  ours: z.object({
    input: z.number().nullish(),
    output: z.number().nullish(),
    cacheHitInput: z.number().nullish(),
  }),
  context_length: z.number().nullish(),
  max_output: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  reasoning_efforts: z.array(z.string()).nullish(),
  note: z.string().nullish(),
});

const responseSchema = z.object({
  currency: z.literal("USD"),
  unit: z.literal("per 1M tokens"),
  models: z.array(apiModelSchema).min(1),
});

type DocumentedFeatures = {
  modelIds: Set<string>;
  features: NonNullable<ModelRecord["features"]>;
};

function parseDocumentedFeatures(html: string): DocumentedFeatures {
  const $ = load(html);
  const rows = new Map(
    $("#params")
      .nextAll("table")
      .first()
      .find("tr")
      .toArray()
      .map((row) => {
        const cells = $(row).find("td");
        return [cells.eq(0).find("code").first().text(), cells] as const;
      }),
  );
  const parameter = (name: string) => {
    const cells = rows.get(name);

    if (!cells) {
      throw new Error(`Wallaby docs no longer list the ${name} parameter`);
    }

    return {
      supported: cells.eq(1).text().trim().startsWith("✓") || undefined,
      status: cells.eq(1).text().trim(),
      codes: cells
        .eq(2)
        .find("code")
        .toArray()
        .map((code) => $(code).text()),
    };
  };
  const modelIds = new Set(parameter("model").codes);

  if (modelIds.size === 0) {
    throw new Error("Wallaby docs no longer list any model ids");
  }

  const responseFormat = parameter("response_format");
  const temperature = parameter("temperature");

  return {
    modelIds,
    features: compactObject({
      tool_call: parameter("tools").supported,
      structured_output:
        responseFormat.codes.includes("json_schema") && responseFormat.supported
          ? true
          : undefined,
      temperature:
        temperature.status === "normalised" ? false : temperature.supported,
    }),
  };
}

export const wallabyProvider: ProviderDefinition = {
  name: "wallaby",
  outputDirectory: "data/providers/wallaby/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://wallabytoken.com/pricing.json", {
      schema: responseSchema,
      label: "Wallaby pricing API error",
    });

    progress?.tick(
      `wallabytoken.com/pricing.json (${response.models.length})`,
      true,
    );

    const documented = parseDocumentedFeatures(
      await fetchText("https://wallabytoken.com/docs", {
        label: "Wallaby docs error",
      }),
    );

    progress?.tick("wallabytoken.com/docs", true);

    return response.models.map((model) =>
      compactObject({
        id: model.id,
        name: model.label ?? model.id,
        open_weights: /\bopen-weight\b/i.test(model.note ?? "") || undefined,
        features: compactObject({
          attachment: hasAttachmentSource(model.input_modalities),
          reasoning:
            Boolean(model.reasoning_efforts?.length) ||
            /\breasoning\b/i.test(model.note ?? "") ||
            undefined,
          ...(documented.modelIds.has(model.id) ? documented.features : {}),
        }),
        pricing: compactObject({
          input: nonNegativeNumber(model.ours.input),
          output: nonNegativeNumber(model.ours.output),
          cache_read: nonNegativeNumber(model.ours.cacheHitInput),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: ["text" as const],
        }),
      }),
    );
  },
};
