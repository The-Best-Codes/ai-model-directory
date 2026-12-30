import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const textOutput: ModelModality[] = ["text"];

const configModelSchema = z.object({
  slug: z.string(),
  display_name: z.string(),
  context_window: z.number().int().nonnegative().optional(),
  supported_reasoning_levels: z.array(z.unknown()).optional(),
  input_modalities: z.array(z.string()).optional(),
  supports_parallel_tool_calls: z.boolean().optional(),
});

const configSchema = z.object({
  models: z.array(configModelSchema).min(1),
});

type PricingInfo = NonNullable<ModelRecord["pricing"]>;

const pricingSections = {
  fugu: "Fugu",
  "fugu-ultra": "Fugu Ultra",
  "fugu-max": "Fugu Max",
} as const;

const pricingRows = {
  input: "Input",
  output: "Output",
  cache_read: "Cached input",
} as const;

function parsePrice(section: string, label: string): number {
  const amount = section.match(
    new RegExp(`"t-en">${label}</span>[^$]*\\$(\\d+(?:\\.\\d+)?)`),
  )?.[1];

  if (!amount) {
    throw new Error(`Sakana pricing page is missing a price for '${label}'`);
  }

  return new Decimal(amount).toNumber();
}

function startsInFuture(section: string): boolean {
  const start = section.match(
    /"t-en">From (\w+ \d+, \d{4}),[^<]*\((\d{2}:\d{2}) UTC\)/,
  );

  return (
    start !== null && Date.parse(`${start[1]} ${start[2]} UTC`) > Date.now()
  );
}

function parsePricing(html: string): Map<string, PricingInfo> {
  const sections = new Map(
    html
      .split('<div class="fg-subcell__name">')
      .slice(1)
      .map((section) => [section.split("<")[0]?.trim(), section]),
  );
  const result = new Map<string, PricingInfo>();

  for (const [slug, heading] of Object.entries(pricingSections)) {
    const section = sections.get(heading);

    if (!section) {
      throw new Error(
        `Sakana pricing page is missing the '${heading}' section`,
      );
    }

    if (startsInFuture(section)) {
      continue;
    }

    result.set(slug, {
      input: parsePrice(section, pricingRows.input),
      output: parsePrice(section, pricingRows.output),
      cache_read: parsePrice(section, pricingRows.cache_read),
    });
  }

  return result;
}

async function fetchPricing(): Promise<Map<string, PricingInfo>> {
  const html = await fetchText("https://sakana.ai/fugu/", {
    label: "Sakana pricing page error",
  });
  return parsePricing(html);
}

export const sakanaProvider: ProviderDefinition = {
  name: "sakana",
  outputDirectory: "data/providers/sakana/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const config = await fetchJson(
      "https://raw.githubusercontent.com/SakanaAI/fugu/refs/heads/main/configs/files/fugu.json",
      { schema: configSchema, label: "Sakana Fugu config error" },
    );
    progress?.tick(`fugu.json (${config.models.length})`, true);

    const pricing = await fetchPricing();
    progress?.tick(`pricing (${pricing.size})`, pricing.size > 0);

    return config.models.map((model) => {
      const input = filterModalities(model.input_modalities);

      return compactObject({
        id: model.slug,
        name: model.display_name,
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: model.supported_reasoning_levels?.length
            ? true
            : undefined,
          tool_call: model.supports_parallel_tool_calls,
        }),
        limit: compactObject({ context: model.context_window }),
        modalities: compactObject({ input, output: textOutput }),
        pricing: pricing.get(model.slug),
      });
    });
  },
};
