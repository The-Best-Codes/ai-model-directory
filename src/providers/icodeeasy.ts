import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  convertCurrencyAmount,
  fetchCurrencyExchangeRate,
} from "../lib/pricing.ts";
import type { ModelRecord } from "../schema.ts";
import { hasAttachmentSupport } from "./helpers.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const catalogSchema = z.object({
  data: z.array(z.object({ id: z.string().min(1) })).min(1),
});

const capabilitiesSchema = z.object({
  models: z
    .array(
      z.object({
        id: z.string(),
        capabilities: z.record(z.string(), z.string()),
      }),
    )
    .min(1),
});

const priceSchema = z.number().nonnegative().nullish();

const pricingSchema = z.object({
  pricing: z
    .array(
      z.object({
        provider: z.string().nullish(),
        model_id: z.string().nullish(),
        model_display: z.string().nullish(),
        input_rmb: priceSchema,
        output_rmb: priceSchema,
        cache_read_rmb: priceSchema,
        cache_write_rmb: priceSchema,
        image_rmb: priceSchema,
      }),
    )
    .min(1),
});

const openrouterVendors = new Map([
  ["gemini", "google"],
  ["kimi", "moonshotai"],
  ["minim", "minimax"],
  ["zhip", "z-ai"],
]);

function openrouterId(provider: string, id: string): string {
  const vendor = openrouterVendors.get(provider) ?? provider;
  const model = id.toLowerCase();
  if (vendor === "moonshotai" && /^k\d/.test(model)) {
    const base = model === "k3.1-pro-highspeed" ? "k3.1-pro" : model;
    return `moonshotai/kimi-${base}`;
  }
  return `${vendor}/${model}`;
}

export const icodeeasyProvider: ProviderDefinition = {
  name: "icodeeasy",
  outputDirectory: "data/providers/icodeeasy/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 5);

    const catalog = await fetchJson("https://api.icodeeasy.ai/v1/models", {
      schema: catalogSchema,
      label: "I Code Easy model list error",
    });
    const available = new Set(catalog.data.map((model) => model.id));
    progress?.tick(`api.icodeeasy.ai/v1/models (${available.size})`, true);

    const { pricing } = await fetchJson(
      "https://icodeeasy.ai/api/public/model-pricing",
      { schema: pricingSchema, label: "I Code Easy pricing error" },
    );
    progress?.tick(
      `icodeeasy.ai/api/public/model-pricing (${pricing.length})`,
      true,
    );

    const capabilities = await fetchJson(
      "https://icodeeasy.ai/model-capabilities.json",
      { schema: capabilitiesSchema, label: "I Code Easy capabilities error" },
    );
    const capabilitiesById = new Map(
      capabilities.models.map((model) => [model.id, model.capabilities]),
    );
    progress?.tick(
      `icodeeasy.ai/model-capabilities.json (${capabilitiesById.size})`,
      true,
    );

    const openrouterModels = await openrouterProvider.fetchModels();
    const openrouterById = new Map(
      openrouterModels.map((model) => [model.id.toLowerCase(), model]),
    );
    progress?.tick(
      `openrouter.ai/api/v1/models (${openrouterModels.length})`,
      true,
    );

    const cnyToUsd = await fetchCurrencyExchangeRate("cny", "usd");
    progress?.tick(`cny->usd (${cnyToUsd.toString()})`, true);

    const toUsd = (price: number | null | undefined) =>
      convertCurrencyAmount(price ?? undefined, cnyToUsd);

    const models: ModelRecord[] = [];
    for (const row of pricing) {
      const id = row.model_id;
      if (
        !id ||
        !available.has(id) ||
        row.image_rmb != null ||
        row.input_rmb == null ||
        row.output_rmb == null
      ) {
        continue;
      }

      const matched = openrouterById.get(
        openrouterId(row.provider?.toLowerCase() ?? "", id),
      );
      const caps = capabilitiesById.get(id);
      const input = matched?.modalities?.input?.filter((modality) => {
        if (modality === "text") return true;
        const status = caps?.[`${modality}_input`];
        return status === "supported" || status === "conditional";
      });

      models.push(
        compactObject({
          id,
          name: row.model_display?.trim() || id,
          knowledge_cutoff: matched?.knowledge_cutoff,
          release_date: matched?.release_date,
          open_weights: matched?.open_weights,
          features:
            matched &&
            compactObject({
              ...matched.features,
              attachment: hasAttachmentSupport(input),
            }),
          limit: matched?.limit?.context
            ? { context: matched.limit.context }
            : undefined,
          modalities:
            matched &&
            compactObject({ input, output: matched.modalities?.output }),
          pricing: compactObject({
            input: toUsd(row.input_rmb),
            output: toUsd(row.output_rmb),
            cache_read: toUsd(row.cache_read_rmb),
            cache_write: toUsd(row.cache_write_rmb),
          }),
        }),
      );
    }

    if (!models.length) {
      throw new Error("I Code Easy returned no matching token-priced models");
    }

    return models;
  },
};
