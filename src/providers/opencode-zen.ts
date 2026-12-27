import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z
  .object({
    unit: z.string().optional(),
    price: z.number().optional(),
    cache: z
      .object({
        read: z.number().optional(),
        write: z
          .union([z.number(), z.record(z.string(), z.number())])
          .optional(),
      })
      .optional(),
  })
  .optional();

const dateMultiplierSchema = z.object({
  when: z
    .object({
      date: z.object({ gte: z.string().optional(), lt: z.string().optional() }),
    })
    .strict(),
  factor: z.number().nonnegative(),
});

function currentDateFactor(multipliers: readonly unknown[] | undefined) {
  const today = new Date().toISOString().slice(0, 10);

  return (multipliers ?? []).reduce<Decimal>((total, entry) => {
    const parsed = dateMultiplierSchema.safeParse(entry);

    if (!parsed.success) {
      return total;
    }

    const { gte, lt } = parsed.data.when.date;
    const applies =
      (gte !== undefined || lt !== undefined) &&
      (gte === undefined || today >= gte) &&
      (lt === undefined || today < lt);

    return applies ? total.mul(parsed.data.factor) : total;
  }, new Decimal(1));
}

function tokenPriced(price: z.infer<typeof priceSchema>) {
  return price?.unit === undefined ? price : undefined;
}

function cacheWritePrice(
  write: number | Record<string, number> | undefined,
): number | undefined {
  if (write === undefined || typeof write === "number") {
    return nonNegativeNumber(write);
  }

  const prices = Object.values(write);

  return prices.length > 0 ? nonNegativeNumber(Math.min(...prices)) : undefined;
}

const apiModelSchema = z.object({
  id: z.string(),
  type: z.string().optional(),
  name: z.string().optional(),
  open_weights: z.boolean().optional(),
  knowledge: z.string().optional(),
  release_date: z.string().optional(),
  last_updated: z.string().optional(),
  modalities: z
    .object({
      input: z.array(z.string()).optional(),
      output: z.array(z.string()).optional(),
    })
    .optional(),
  capabilities: z
    .object({
      tools: z.object({ supported: z.boolean().optional() }).optional(),
      reasoning: z.object({ supported: z.boolean().optional() }).optional(),
      structured_output: z.boolean().optional(),
      temperature: z.boolean().optional(),
    })
    .optional(),
  limit: z
    .object({
      context: z.number().optional(),
      input: z.number().optional(),
      output: z.number().optional(),
    })
    .optional(),
  cost: z
    .object({
      text: z
        .object({
          input: priceSchema,
          output: priceSchema,
        })
        .optional(),
      audio: z
        .object({
          input: priceSchema,
          output: priceSchema,
        })
        .optional(),
      multipliers: z.array(z.unknown()).optional(),
    })
    .optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function outputTokenLimit(model: z.infer<typeof apiModelSchema>) {
  const output = model.limit?.output;

  return model.type === "embedding" || output === model.limit?.context
    ? undefined
    : integerGreaterThanZero(output);
}

const mimeModalities: Record<string, string> = {
  image: "image",
  audio: "audio",
  video: "video",
  application: "file",
};

function normalizeModalities(values: readonly string[] | undefined) {
  return filterModalities(
    values?.map((value) => {
      const [type, subtype] = value.split("/");
      return subtype ? (mimeModalities[type!] ?? value) : value;
    }),
  );
}

export const opencodeZenProvider: ProviderDefinition = {
  name: "opencode-zen",
  outputDirectory: "data/providers/opencode-zen/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://opencode.ai/inference/v1/models",
      {
        schema: responseSchema,
        label: "OpenCode Zen API error",
      },
    );

    progress?.tick(
      `opencode.ai/inference/v1/models (${response.data.length})`,
      true,
    );

    if (response.data.every((model) => !model.cost && !model.limit)) {
      throw new Error("OpenCode Zen API returned no model metadata");
    }

    return response.data.map((model) => {
      const input = normalizeModalities(model.modalities?.input);
      const output = normalizeModalities(model.modalities?.output);
      const textInput = tokenPriced(model.cost?.text?.input);
      const textOutput = tokenPriced(model.cost?.text?.output);
      const audioInput = tokenPriced(model.cost?.audio?.input);
      const audioOutput = tokenPriced(model.cost?.audio?.output);
      const dateFactor = currentDateFactor(model.cost?.multipliers);
      const currentPrice = (price: number | undefined) =>
        price === undefined
          ? undefined
          : nonNegativeNumber(dateFactor.mul(price).toNumber());

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        knowledge_cutoff: timestampFromDateInput(model.knowledge),
        release_date: timestampFromDateInput(model.release_date),
        last_updated: timestampFromDateInput(model.last_updated),
        open_weights: model.open_weights,
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: model.capabilities?.reasoning?.supported,
          structured_output: model.capabilities?.structured_output,
          temperature: model.capabilities?.temperature,
          tool_call: model.capabilities?.tools?.supported,
        }),
        pricing: compactObject({
          input: currentPrice(textInput?.price),
          output: currentPrice(textOutput?.price),
          cache_read: currentPrice(textInput?.cache?.read),
          cache_write: currentPrice(cacheWritePrice(textInput?.cache?.write)),
          input_audio: currentPrice(audioInput?.price),
          output_audio: currentPrice(audioOutput?.price),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.limit?.context),
          input: integerGreaterThanZero(model.limit?.input),
          output: outputTokenLimit(model),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
