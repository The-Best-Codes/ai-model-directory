import { z } from "zod";

import { fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import { filterModalities } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const flightChunkPattern = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;

const modelStartPattern = /\{"surface":"/g;

const catalogModelSchema = z.object({
  surface: z.string(),
  label: z.string().nullish(),
  family: z.string(),
  priceIn: z.number().nullish(),
  priceOut: z.number().nullish(),
  heldBack: z.boolean().nullish(),
  inputModalities: z.array(z.string()).nullish(),
  outputModalities: z.array(z.string()).nullish(),
  cache: z
    .object({
      read: z.number().nullish(),
      write: z.number().nullish(),
    })
    .nullish(),
  contextWindow: z.number().nullish(),
  maxOutput: z.number().nullish(),
});

type CatalogModel = z.infer<typeof catalogModelSchema>;

function flightPayload(html: string) {
  return [...html.matchAll(flightChunkPattern)]
    .map(([, chunk]) => JSON.parse(`"${chunk}"`) as string)
    .join("");
}

function objectEnd(text: string, start: number) {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const character = text[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
    } else if (character === '"') {
      inString = true;
    } else if (character === "{") {
      depth += 1;
    } else if (character === "}") {
      depth -= 1;

      if (depth === 0) {
        return index + 1;
      }
    }
  }

  return undefined;
}

function parseCatalogModels(payload: string) {
  const models = new Map<string, CatalogModel>();

  for (const match of payload.matchAll(modelStartPattern)) {
    const end = objectEnd(payload, match.index);

    if (end === undefined) {
      continue;
    }

    try {
      const parsed = catalogModelSchema.safeParse(
        JSON.parse(payload.slice(match.index, end)),
      );

      if (parsed.success && !models.has(parsed.data.surface)) {
        models.set(parsed.data.surface, parsed.data);
      }
    } catch {
      continue;
    }
  }

  return [...models.values()];
}

export const tokenharborProvider: ProviderDefinition = {
  name: "tokenharbor",
  outputDirectory: "data/providers/tokenharbor/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const html = await fetchText("https://tokenharbor.ai/models", {
      label: "Token Harbor models page error",
    });

    const models = parseCatalogModels(flightPayload(html)).filter(
      (model) => !model.heldBack,
    );

    progress?.tick(
      `tokenharbor.ai/models (${models.length})`,
      models.length > 0,
    );

    if (models.length === 0) {
      throw new Error("Token Harbor model catalog not found");
    }

    return models.map((model) => {
      const input = filterModalities(model.inputModalities);

      return compactObject({
        id: model.surface,
        name: model.label ?? model.surface,
        features: { attachment: (input?.length ?? 0) > 1 },
        pricing: compactObject({
          input: nonNegativeNumber(model.priceIn),
          output: nonNegativeNumber(model.priceOut),
          cache_read: nonNegativeNumber(model.cache?.read),
          cache_write: nonNegativeNumber(model.cache?.write),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.contextWindow),
          output: integerGreaterThanZero(model.maxOutput),
        }),
        modalities: compactObject({
          input,
          output: filterModalities(model.outputModalities),
        }),
      });
    });
  },
};
