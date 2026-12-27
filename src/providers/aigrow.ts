import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
} from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const releasesUrl = "https://aigrow.gg/data/research/llm-api-prices.csv";

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
  name: z.string().nullish(),
  context_length: z.number().nullish(),
  pricing: z.object({
    prompt: z.string().nullish(),
    completion: z.string().nullish(),
    input_cache_read: z.string().nullish(),
    input_cache_write: z.string().nullish(),
  }),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).nullish(),
      output_modalities: z.array(z.string()).nullish(),
    })
    .nullish(),
  top_provider: z
    .object({ max_completion_tokens: z.number().nullish() })
    .nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  reasoning: z
    .object({ supported_efforts: z.array(z.string()).nullish() })
    .nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const mediaModelSchema = z.object({ id: z.string(), name: z.string() });

const priceListSchema = z.object({
  image_models: z.array(mediaModelSchema),
  video_models: z.array(mediaModelSchema),
});

type ApiModel = z.infer<typeof apiModelSchema>;
type Release = { release_date?: string; open_weights?: boolean };

function parseReleases(csv: string): Map<string, Release> {
  const [header = [], ...rows] = csv
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(","));
  const nameIndex = header.indexOf("model");
  const releasedIndex = header.indexOf("released");
  const weightsIndex = header.indexOf("open_weights");

  if (nameIndex < 0 || releasedIndex < 0 || weightsIndex < 0) {
    throw new Error("AIGROW model list is missing expected columns");
  }

  return new Map(
    rows.map((row) => {
      const released = row[releasedIndex] ?? "";
      const weights = row[weightsIndex];

      return [
        row[nameIndex] ?? "",
        compactObject({
          release_date: /^\d{4}-\d{2}-\d{2}$/.test(released)
            ? timestampFromDateInput(released)
            : undefined,
          open_weights:
            weights === "yes" ? true : weights === "no" ? false : undefined,
        }),
      ];
    }),
  );
}

function outputLimit(model: ApiModel): number | undefined {
  const output = integerGreaterThanZero(
    model.top_provider?.max_completion_tokens,
  );
  const context = integerGreaterThanZero(model.context_length);

  if (output === undefined || context === undefined) {
    return output;
  }

  return new Decimal(output).gte(new Decimal(context).times(0.9))
    ? undefined
    : output;
}

export const aigrowProvider: ProviderDefinition = {
  name: "aigrow",
  outputDirectory: "data/providers/aigrow/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson("https://aigrow.gg/v1/models", {
      schema: responseSchema,
      label: "AIGROW API error",
    });
    progress?.tick(`aigrow.gg/v1/models (${response.data.length})`, true);

    const priceList = await fetchJson("https://aigrow.gg/v1/pricing", {
      schema: priceListSchema,
      label: "AIGROW pricing API error",
    });
    progress?.tick("aigrow.gg/v1/pricing", true);

    const releases = parseReleases(
      await fetchText(releasesUrl, { label: "AIGROW model list error" }),
    );
    progress?.tick(`llm-api-prices.csv (${releases.size})`, true);

    const models = response.data.map((model) => {
      const name = model.display_name ?? model.name ?? model.id;
      const input = filterModalities(model.architecture?.input_modalities);
      const parameters = model.supported_parameters;

      return compactObject({
        id: model.id,
        name,
        ...releases.get(name),
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: model.reasoning?.supported_efforts?.length
            ? true
            : undefined,
          tool_call: parameters?.includes("tools"),
          structured_output: parameters?.includes("structured_outputs"),
        }),
        pricing: compactObject({
          input: pricePerMillion(model.pricing.prompt),
          output: pricePerMillion(model.pricing.completion),
          cache_read: pricePerMillion(model.pricing.input_cache_read),
          cache_write: pricePerMillion(model.pricing.input_cache_write),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: outputLimit(model),
        }),
        modalities: compactObject({
          input,
          output: filterModalities(model.architecture?.output_modalities),
        }),
      });
    });

    if (!models.some((model) => model.release_date !== undefined)) {
      throw new Error("AIGROW model list matched no models");
    }

    const modelIds = new Set(models.map((model) => model.id));
    const mediaModels = [
      ...priceList.image_models.map((model) => ({
        ...model,
        modalities: { output: ["image" as const] },
      })),
      ...priceList.video_models.map((model) => ({
        ...model,
        modalities: { output: ["video" as const] },
      })),
    ].filter((model) => !modelIds.has(model.id));

    return [...models, ...mediaModels];
  },
};
