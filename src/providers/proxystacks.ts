import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const microDollarsPerDollar = new Decimal(1_000_000);

const apiRateSchema = z.object({
  public_model_id: z.string(),
  context_length: z.number().nullish(),
  input_micro_usd_per_1m: z.number().nullish(),
  output_micro_usd_per_1m: z.number().nullish(),
  cache_hit_micro_usd_per_1m: z.number().nullish(),
  cache_write_5m_micro_usd_per_1m: z.number().nullish(),
});

const responseSchema = z.object({ rates: z.array(apiRateSchema) });

function dollars(microDollars: number | null | undefined) {
  return microDollars === null || microDollars === undefined || microDollars < 0
    ? undefined
    : new Decimal(microDollars).div(microDollarsPerDollar).toNumber();
}

function positiveDollars(microDollars: number | null | undefined) {
  return microDollars === 0 ? undefined : dollars(microDollars);
}

export const proxystacksProvider: ProviderDefinition = {
  name: "proxystacks",
  outputDirectory: "data/providers/proxystacks/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://proxystacks.com/public/model-rates",
      { schema: responseSchema, label: "ProxyStacks model rates API error" },
    );

    progress?.tick(
      `proxystacks.com/public/model-rates (${response.rates.length})`,
      true,
    );

    return response.rates.map((rate) =>
      compactObject({
        id: rate.public_model_id,
        name: rate.public_model_id,
        pricing: compactObject({
          input: dollars(rate.input_micro_usd_per_1m),
          output: dollars(rate.output_micro_usd_per_1m),
          cache_read: positiveDollars(rate.cache_hit_micro_usd_per_1m),
          cache_write: positiveDollars(rate.cache_write_5m_micro_usd_per_1m),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(rate.context_length),
        }),
      }),
    );
  },
};
