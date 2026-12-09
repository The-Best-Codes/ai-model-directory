import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const tokensPerMillion = new Decimal(1_000_000);

const apiModelSchema = z.object({
  openai: z.object({ id: z.string() }),
  title: z.string().nullish(),
  categories: z.array(z.string()),
  created: z.number().nullish(),
  huggingface_rel_url: z.string().nullish(),
  limits: z
    .object({
      max_context_length: z.number().nullish(),
      max_completion_tokens: z.number().nullish(),
    })
    .nullish(),
  pricing: z
    .object({
      in_token_unit: z.number().nullish(),
      in_token_price: z.number().nullish(),
      out_token_unit: z.number().nullish(),
      out_token_price: z.number().nullish(),
      cached_token_unit: z.number().nullish(),
      cached_token_price: z.number().nullish(),
    })
    .nullish(),
  capabilities: z.array(z.string()),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;

function pricePerMillion(
  price: number | null | undefined,
  unit: number | null | undefined,
) {
  if (
    price === null ||
    price === undefined ||
    unit === null ||
    unit === undefined ||
    price < 0 ||
    unit <= 0
  ) {
    return undefined;
  }

  return new Decimal(price).mul(tokensPerMillion).div(unit).toNumber();
}

function modalities(model: ApiModel) {
  const imageInput = hasAnyString(model.capabilities, "image_input");

  if (hasAnyString(model.categories, "image-gen")) {
    return {
      input: ["text", "image"] as ModelModality[],
      output: ["image"] as ModelModality[],
    };
  }

  if (hasAnyString(model.categories, "ocr")) {
    return {
      input: ["image", "file"] as ModelModality[],
      output: ["text"] as ModelModality[],
    };
  }

  if (hasAnyString(model.categories, "embedding")) {
    return { input: imageInput ? ["text", "image"] : ["text"] } as {
      input: ModelModality[];
    };
  }

  return {
    input: (imageInput ? ["text", "image"] : ["text"]) as ModelModality[],
    output: ["text"] as ModelModality[],
  };
}

export const akiIoProvider: ProviderDefinition = {
  name: "aki-io",
  outputDirectory: "data/providers/aki-io/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://aki.io/api/models", {
      schema: responseSchema,
      label: "AKI.IO API error",
    });

    progress?.tick(`aki.io/api/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const chat = !hasAnyString(
        model.categories,
        "image-gen",
        "ocr",
        "embedding",
      );
      const pricing = model.pricing;

      return compactObject({
        id: model.openai.id,
        name: model.title ?? model.openai.id,
        release_date: timestampFromUnixSeconds(model.created),
        open_weights: model.huggingface_rel_url ? true : undefined,
        features: chat
          ? {
              attachment: hasAnyString(model.capabilities, "image_input"),
              reasoning: hasAnyString(model.capabilities, "reasoning"),
              tool_call: hasAnyString(model.capabilities, "tool_calls"),
              structured_output: hasAnyString(
                model.capabilities,
                "structured_outputs",
              ),
            }
          : undefined,
        pricing: pricing
          ? compactObject({
              input: pricePerMillion(
                pricing.in_token_price,
                pricing.in_token_unit,
              ),
              output: chat
                ? pricePerMillion(
                    pricing.out_token_price,
                    pricing.out_token_unit,
                  )
                : undefined,
              cache_read: pricePerMillion(
                pricing.cached_token_price,
                pricing.cached_token_unit,
              ),
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.limits?.max_context_length),
          output: integerGreaterThanZero(model.limits?.max_completion_tokens),
        }),
        modalities: modalities(model),
      });
    });
  },
};
