import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const pageSize = 100;

const outputModalityByTag = new Map<string, ModelModality>([
  ["LLM", "text"],
  ["Image Generation", "image"],
  ["Image Generations", "image"],
]);

const priceInfoSchema = z.object({
  platform_input_price: z.number().nullable().optional(),
  platform_output_price: z.number().nullable().optional(),
  platform_cache_read_price: z.number().nullable().optional(),
  platform_cache_creation_price: z.number().nullable().optional(),
  suffix: z.string().nullable().optional(),
  context_length: z.number().nullable().optional(),
  file_support_type: z.union([z.number(), z.boolean()]).nullable().optional(),
});

const definitionSchema = z.object({ title: z.string().optional() });

const productSchema = z.object({
  name: z.string(),
  alias_name: z.string().nullable().optional(),
  product_type: z.string(),
  tag: z.string(),
  created_time: z.string().nullable().optional(),
  modified_on: z.number().nullable().optional(),
  open_source_url: z.string().nullable().optional(),
  definition: z.array(definitionSchema).nullable().optional(),
  price_info: z.array(priceInfoSchema).nullable().optional(),
  model_capabilities: z
    .object({
      audio: z.boolean().optional(),
      image: z.boolean().optional(),
      video: z.boolean().optional(),
      thinking: z.boolean().optional(),
      function_call: z.boolean().optional(),
    })
    .nullable()
    .optional()
    .catch(undefined),
});

const responseSchema = z.object({
  code: z.number(),
  data: z.object({
    total_count: z.number(),
    products: z.array(productSchema).min(1),
  }),
});

function looksLikeStructuredOutput(value: string | undefined): boolean {
  return /structured output/i.test(value ?? "");
}

function fileSupportToModalities(
  value: number | boolean | null | undefined,
): readonly string[] {
  if (value === 1) {
    return ["file"];
  }

  if (value === 2) {
    return ["image", "file"];
  }

  return [];
}

async function fetch302Json(page: number) {
  const url = new URL("https://302.ai/api/cache/product-list");
  url.searchParams.set("lang", "en");
  url.searchParams.set("page", String(page));
  url.searchParams.set("page_size", String(pageSize));
  url.searchParams.set("category", "api");

  return fetchJson(url, {
    schema: responseSchema,
    label: `302.AI API error (page ${page})`,
  });
}

export const ai302Provider: ProviderDefinition = {
  name: "302ai",
  outputDirectory: "data/providers/302ai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const firstPage = await fetch302Json(1);
    const products = [...firstPage.data.products];
    const pageCount = Math.ceil(firstPage.data.total_count / pageSize);

    progress?.tick(
      `302.ai page 1/${pageCount} (${firstPage.data.products.length})`,
      true,
    );

    if (pageCount > 1) {
      progress?.beginPhase("details", pageCount - 1);

      for (let page = 2; page <= pageCount; page += 1) {
        const response = await fetch302Json(page);
        products.push(...response.data.products);
        progress?.tick(
          `302.ai page ${page}/${pageCount} (${response.data.products.length})`,
          true,
        );
      }
    }

    const models = products.filter(
      (product) =>
        product.product_type === "api_model" &&
        outputModalityByTag.has(product.tag),
    );

    if (
      products.length < firstPage.data.total_count ||
      !models.some((product) => product.tag === "LLM")
    ) {
      throw new Error("302.AI product list was incomplete");
    }

    return models.map((product) => {
      const pricingEntries = product.price_info ?? [];
      const maxContext = pricingEntries.reduce<number | undefined>(
        (current, entry) => {
          const next = integerGreaterThanZero(entry.context_length);

          if (next === undefined) {
            return current;
          }

          return current === undefined ? next : Math.max(current, next);
        },
        undefined,
      );
      const tokenPricingEntries = pricingEntries.filter(
        (entry) => !entry.suffix || /1M tokens/i.test(entry.suffix),
      );
      const minPrice = (
        field:
          | "platform_input_price"
          | "platform_output_price"
          | "platform_cache_read_price"
          | "platform_cache_creation_price",
      ) =>
        tokenPricingEntries.reduce<number | undefined>((current, entry) => {
          const next = nonNegativeNumber(entry[field]);

          if (next === undefined) {
            return current;
          }

          return current === undefined ? next : Math.min(current, next);
        }, undefined);
      const capabilities = Object.values(
        product.model_capabilities ?? {},
      ).includes(true)
        ? product.model_capabilities
        : undefined;
      const outputModality = outputModalityByTag.get(product.tag);
      const inputModalities =
        outputModality === "text"
          ? filterModalities([
              "text",
              ...(capabilities?.audio ? ["audio"] : []),
              ...(capabilities?.image ? ["image"] : []),
              ...(capabilities?.video ? ["video"] : []),
              ...pricingEntries.flatMap((entry) => [
                ...fileSupportToModalities(entry.file_support_type),
              ]),
            ])
          : undefined;

      return compactObject({
        id: product.alias_name?.trim() || product.name,
        name: product.name,
        release_date: timestampFromDateInput(product.created_time),
        last_updated: timestampFromUnixSeconds(product.modified_on),
        open_weights: product.open_source_url ? true : undefined,
        features: compactObject({
          attachment: capabilities
            ? hasAttachmentSupport(inputModalities)
            : undefined,
          reasoning: capabilities?.thinking || undefined,
          tool_call: capabilities?.function_call,
          structured_output:
            product.definition?.some((entry) =>
              looksLikeStructuredOutput(entry.title),
            ) || undefined,
        }),
        pricing: compactObject({
          input: minPrice("platform_input_price"),
          output: minPrice("platform_output_price"),
          cache_read: minPrice("platform_cache_read_price") || undefined,
          cache_write: minPrice("platform_cache_creation_price") || undefined,
        }),
        limit: compactObject({
          context: maxContext,
        }),
        modalities: compactObject({
          input: inputModalities,
          output: outputModality ? [outputModality] : undefined,
        }),
      });
    });
  },
};
