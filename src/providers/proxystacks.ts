import Decimal from "decimal.js";
import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const microDollarsPerDollar = new Decimal(1_000_000);

const minutesPerWeek = 7 * 24 * 60;
const modelPageConcurrency = 4;

const offPeakWindowSchema = z.object({
  days: z.array(z.number()),
  start: z.number(),
  end: z.number(),
});

const apiRateSchema = z.object({
  public_model_id: z.string(),
  context_length: z.number().nullish(),
  input_micro_usd_per_1m: z.number().nullish(),
  output_micro_usd_per_1m: z.number().nullish(),
  cache_hit_micro_usd_per_1m: z.number().nullish(),
  cache_write_5m_micro_usd_per_1m: z.number().nullish(),
  offpeak_windows: z.array(offPeakWindowSchema).nullish(),
  offpeak_input_micro_usd_per_1m: z.number().nullish(),
  offpeak_output_micro_usd_per_1m: z.number().nullish(),
  offpeak_cache_hit_micro_usd_per_1m: z.number().nullish(),
});

const responseSchema = z.object({ rates: z.array(apiRateSchema).min(1) });

type ApiRate = z.infer<typeof apiRateSchema>;

function dollars(microDollars: number | null | undefined) {
  return microDollars === null || microDollars === undefined || microDollars < 0
    ? undefined
    : new Decimal(microDollars).div(microDollarsPerDollar).toNumber();
}

function positiveDollars(microDollars: number | null | undefined) {
  return microDollars === 0 ? undefined : dollars(microDollars);
}

function isMostlyOffPeak(rate: ApiRate): boolean {
  const offPeakMinutes = (rate.offpeak_windows ?? []).reduce(
    (total, { days, start, end }) => total + days.length * (end - start + 1),
    0,
  );

  return offPeakMinutes > minutesPerWeek / 2;
}

function ratePricing(rate: ApiRate): ModelRecord["pricing"] {
  const offPeak = isMostlyOffPeak(rate);
  const typicalRate = (
    peak: number | null | undefined,
    discounted: number | null | undefined,
  ) => (offPeak ? (discounted ?? peak) : peak);

  return compactObject({
    input: dollars(
      typicalRate(
        rate.input_micro_usd_per_1m,
        rate.offpeak_input_micro_usd_per_1m,
      ),
    ),
    output: dollars(
      typicalRate(
        rate.output_micro_usd_per_1m,
        rate.offpeak_output_micro_usd_per_1m,
      ),
    ),
    cache_read: positiveDollars(
      typicalRate(
        rate.cache_hit_micro_usd_per_1m,
        rate.offpeak_cache_hit_micro_usd_per_1m,
      ),
    ),
    cache_write: positiveDollars(rate.cache_write_5m_micro_usd_per_1m),
  });
}

async function fetchDisplayName(id: string): Promise<string | undefined> {
  const markdown = await fetchText(
    `https://proxystacks.com/en/models/${encodeURIComponent(id)}`,
    {
      headers: { Accept: "text/markdown" },
      label: `ProxyStacks model page error for ${id}`,
    },
  ).catch(() => "");
  const [name, titleId] =
    markdown.match(/^# (.+?) \(`([^`]+)`\)/)?.slice(1) ?? [];

  return titleId === id ? name : undefined;
}

export const proxystacksProvider: ProviderDefinition = {
  name: "proxystacks",
  outputDirectory: "data/providers/proxystacks/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(
      "https://proxystacks.com/public/model-rates",
      { schema: responseSchema, label: "ProxyStacks model rates API error" },
    );

    progress?.tick(
      `proxystacks.com/public/model-rates (${response.rates.length})`,
      true,
    );

    const displayNames = await mapWithConcurrency(
      response.rates,
      modelPageConcurrency,
      (rate) => fetchDisplayName(rate.public_model_id),
    );

    progress?.tick(
      `proxystacks.com/en/models (${displayNames.filter(Boolean).length})`,
      true,
    );

    return response.rates.map((rate, index) =>
      compactObject({
        id: rate.public_model_id,
        name: displayNames[index] ?? rate.public_model_id,
        pricing: ratePricing(rate),
        limit: compactObject({
          context: integerGreaterThanZero(rate.context_length),
        }),
      }),
    );
  },
};
