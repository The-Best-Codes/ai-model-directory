import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { timestampFromDateInput } from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSignificantDigits = 12;
const imageGenerationPath = "/v1/images/generations";

const ratesSchema = z.object({
  p: z.number().optional(),
  c: z.number().optional(),
  cr: z.number().optional(),
  cc: z.number().optional(),
  ai: z.number().optional(),
  ao: z.number().optional(),
});

const apiModelSchema = z.object({
  model_name: z.string(),
  configured: z.boolean(),
  price_factor: z.number().positive(),
  unit_prices: z
    .array(z.object({ name: z.string(), rates: ratesSchema }))
    .nullish(),
  paths: z.array(z.string()).nullish(),
  tags: z.array(z.string()).nullish(),
  info: z.object({ release_date: z.string().optional() }).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

function normalizeKey(id: string): string {
  return id
    .split("/")
    .at(-1)!
    .toLowerCase()
    .replace(/[.:]/g, "-")
    .replace(/-\d{8}$/, "");
}

function modelPricing(model: ApiModel): ModelRecord["pricing"] {
  const rates = (
    model.unit_prices?.find(({ name }) => name === "off_peak") ??
    model.unit_prices?.[0]
  )?.rates;

  if (!model.configured || rates?.p === undefined) {
    return undefined;
  }

  const price = (rate: number | undefined) =>
    rate === undefined
      ? undefined
      : new Decimal(rate)
          .mul(model.price_factor)
          .toSignificantDigits(priceSignificantDigits)
          .toNumber();

  return compactObject({
    input: price(rates.p),
    output: price(rates.c),
    cache_read: price(rates.cr),
    cache_write: price(rates.cc),
    input_audio: price(rates.ai),
    output_audio: price(rates.ao),
  });
}

function pastReleaseDate(value: string | undefined): string | undefined {
  const timestamp = timestampFromDateInput(value, { rejectEpoch: true });

  return timestamp !== undefined &&
    new Decimal(timestamp).lte(Math.floor(Date.now() / 1000))
    ? timestamp
    : undefined;
}

function catalogModalities(model: ApiModel): {
  input?: ModelModality[];
  output?: ModelModality[];
} {
  if (model.paths?.includes(imageGenerationPath)) {
    return { output: ["image"] };
  }

  return model.tags?.includes("多模态")
    ? { input: ["text", "image"], output: ["text"] }
    : {};
}

export const evensailProvider: ProviderDefinition = {
  name: "evensail",
  outputDirectory: "data/providers/evensail/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://evensail.net/api/pricing", {
      schema: responseSchema,
      label: "Evensail pricing API error",
    });

    progress?.tick(`evensail.net/api/pricing (${response.data.length})`, true);

    const openrouterModels = await openrouterProvider.fetchModels();
    const openrouterByKey = new Map<string, ModelRecord>();

    for (const model of openrouterModels) {
      const key = normalizeKey(model.id);

      if (!openrouterByKey.has(key)) {
        openrouterByKey.set(key, model);
      }
    }

    progress?.tick(
      `openrouter.ai/api/v1/models (${openrouterModels.length})`,
      true,
    );

    return response.data.map((model) => {
      const matched = openrouterByKey.get(normalizeKey(model.model_name));
      const fallback = catalogModalities(model);
      const input = matched?.modalities?.input ?? fallback.input;

      return compactObject({
        id: model.model_name,
        name: matched?.name ?? model.model_name,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date:
          pastReleaseDate(model.info?.release_date) ?? matched?.release_date,
        open_weights: matched?.open_weights,
        features: compactObject({
          ...matched?.features,
          attachment:
            matched?.features?.attachment ??
            (input ? input.length > 1 : undefined),
        }),
        pricing: modelPricing(model),
        limit: matched?.limit,
        modalities: compactObject({
          input,
          output: matched?.modalities?.output ?? fallback.output,
        }),
      });
    });
  },
};
