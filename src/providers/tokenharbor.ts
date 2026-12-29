import Decimal from "decimal.js";
import { z } from "zod";

import { fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const flightChunkPattern = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;

const catalogStartPattern = /\{"rows":\[\{"surface":"/;

const minutesPerDay = 1440;
const daysPerWeek = 7;

const reasoningSchema = z
  .object({
    efforts: z.array(z.string()).nullish(),
    can_disable: z.boolean().nullish(),
  })
  .nullish();

const speedBuildSchema = z.object({
  surface: z.string(),
  label: z.string().nullish(),
  reasoning: reasoningSchema,
  priceIn: z.number().nullish(),
  priceOut: z.number().nullish(),
});

const peakWindowSchema = z.object({
  startMinuteUtc: z.number(),
  endMinuteUtc: z.number(),
  days: z.array(z.number()),
});

const offPeakSchema = z.object({
  priceIn: z.number(),
  priceOut: z.number(),
  cacheRead: z.number().nullish(),
  hours: z.object({
    startMinuteUtc: z.number(),
    endMinuteUtc: z.number(),
    peakWindows: z.array(peakWindowSchema).nullish(),
  }),
});

const catalogModelSchema = speedBuildSchema.extend({
  isFree: z.boolean().nullish(),
  offPeak: offPeakSchema.nullish(),
  speedBuilds: z.array(speedBuildSchema),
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

const catalogSchema = z.object({
  rows: z.array(catalogModelSchema).min(1),
  freeRows: z.array(catalogModelSchema),
  otherRows: z.array(catalogModelSchema),
});

type CatalogModel = z.infer<typeof catalogModelSchema>;
type OffPeak = z.infer<typeof offPeakSchema>;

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

function resolveReferences(value: unknown, catalog: unknown): unknown {
  if (typeof value === "string") {
    const path = value.match(/^\$[0-9a-f]+:(?:.*:)?props:(.+)$/)?.[1];

    if (!path) {
      return value;
    }

    const target = path
      .split(":")
      .reduce<unknown>(
        (current, key) =>
          (current as Record<string, unknown> | null | undefined)?.[key],
        catalog,
      );

    return target === undefined ? value : resolveReferences(target, catalog);
  }

  if (Array.isArray(value)) {
    return value.map((entry) => resolveReferences(entry, catalog));
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        resolveReferences(entry, catalog),
      ]),
    );
  }

  return value;
}

function parseCatalogModels(payload: string) {
  const start = payload.search(catalogStartPattern);
  const end = start < 0 ? undefined : objectEnd(payload, start);

  if (end === undefined) {
    throw new Error("Token Harbor model catalog not found");
  }

  const catalog: unknown = JSON.parse(payload.slice(start, end));
  const { rows, freeRows, otherRows } = catalogSchema.parse(
    resolveReferences(catalog, catalog),
  );

  return [...rows, ...freeRows, ...otherRows];
}

function coversMostOfTheWeek({ hours }: OffPeak) {
  const minutesPerWeek = new Decimal(minutesPerDay).mul(daysPerWeek);
  const windowMinutes = new Decimal(hours.endMinuteUtc)
    .minus(hours.startMinuteUtc)
    .plus(minutesPerDay)
    .mod(minutesPerDay);
  const offPeakMinutes = hours.peakWindows
    ? hours.peakWindows.reduce(
        (remaining, { startMinuteUtc, endMinuteUtc, days }) =>
          remaining.minus(
            new Decimal(endMinuteUtc).minus(startMinuteUtc).mul(days.length),
          ),
        minutesPerWeek,
      )
    : windowMinutes.mul(daysPerWeek);

  return offPeakMinutes.gt(minutesPerWeek.div(2));
}

function usualPricing(model: CatalogModel) {
  const offPeak =
    model.offPeak && coversMostOfTheWeek(model.offPeak)
      ? model.offPeak
      : undefined;

  return compactObject({
    input: nonNegativeNumber(offPeak?.priceIn ?? model.priceIn),
    output: nonNegativeNumber(offPeak?.priceOut ?? model.priceOut),
    cache_read: nonNegativeNumber(offPeak?.cacheRead ?? model.cache?.read),
    cache_write: nonNegativeNumber(model.cache?.write),
  });
}

function supportsReasoning(reasoning: z.infer<typeof reasoningSchema>) {
  return (reasoning?.efforts?.length ?? 0) > 0 ||
    typeof reasoning?.can_disable === "boolean"
    ? true
    : undefined;
}

function toModelRecords(model: CatalogModel): ModelRecord[] {
  const input = filterModalities(model.inputModalities);
  const attachment = hasAttachmentSupport(input);
  const shared = {
    limit: compactObject({
      context: integerGreaterThanZero(model.contextWindow),
      output: integerGreaterThanZero(model.maxOutput),
    }),
    modalities: compactObject({
      input,
      output: filterModalities(model.outputModalities),
    }),
  };
  const name = model.label ?? model.surface;

  return [
    {
      ...shared,
      id: model.surface,
      name: model.isFree ? `${name} (Free)` : name,
      features: compactObject({
        attachment,
        reasoning: supportsReasoning(model.reasoning),
      }),
      pricing: usualPricing(model),
    },
    ...model.speedBuilds.map((build) => ({
      ...shared,
      id: build.surface,
      name: build.label ?? build.surface,
      features: compactObject({
        attachment,
        reasoning: supportsReasoning(build.reasoning),
      }),
      pricing: compactObject({
        input: nonNegativeNumber(build.priceIn),
        output: nonNegativeNumber(build.priceOut),
      }),
    })),
  ];
}

export const tokenharborProvider: ProviderDefinition = {
  name: "tokenharbor",
  outputDirectory: "data/providers/tokenharbor/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const html = await fetchText("https://tokenharbor.ai/models", {
      label: "Token Harbor models page error",
    });

    const models = parseCatalogModels(flightPayload(html)).flatMap(
      toModelRecords,
    );

    progress?.tick(`tokenharbor.ai/models (${models.length})`, true);

    return models;
  },
};
