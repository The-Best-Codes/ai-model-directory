import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const freeInputBudget = 15_000;
const contextVariantReplyReserve = 8_192;
const placeholderOutputShare = new Decimal("0.9");
const tokenPriceUnits = new Set(["1M tokens", "1M input tokens"]);

const modalitiesByType: Record<string, ModelRecord["modalities"]> = {
  image: { input: ["text"], output: ["image"] },
  video: { input: ["text"], output: ["video"] },
  tts: { input: ["text"], output: ["audio"] },
  stt: { input: ["audio"], output: ["text"] },
  embed: { input: ["text"] },
  decide: { input: ["text"] },
};

const apiModelSchema = z.object({
  id: z.string(),
  type: z.string(),
  display_name: z.string().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  context_window: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  release_date: z.string().nullish(),
  knowledge_cutoff: z.string().nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  capabilities: z
    .object({
      tools: z.boolean().nullish(),
      reasoning: z.boolean().nullish(),
      vision: z.boolean().nullish(),
      audio: z.boolean().nullish(),
      video: z.boolean().nullish(),
      pdf: z.boolean().nullish(),
      structured_output: z.boolean().nullish(),
    })
    .nullish(),
  payg_usd_per_1m: z
    .object({
      input: z.number().nullish(),
      output: z.number().nullish(),
      cache_read: z.number().nullish(),
      cache_write: z.number().nullish(),
    })
    .nullish(),
  pricing: z.object({ unit: z.string(), usd: z.number() }).nullish(),
  free: z.boolean().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

function mapPricing(model: ApiModel): ModelRecord["pricing"] {
  if (model.free) {
    return { input: 0, output: 0 };
  }

  if (model.pricing) {
    return tokenPriceUnits.has(model.pricing.unit)
      ? compactObject({ input: nonNegativeNumber(model.pricing.usd) })
      : undefined;
  }

  const price = model.payg_usd_per_1m;

  return compactObject({
    input: nonNegativeNumber(price?.input),
    output: nonNegativeNumber(price?.output),
    cache_read: nonNegativeNumber(price?.cache_read),
    cache_write: nonNegativeNumber(price?.cache_write),
  });
}

function mapInputBudget(
  model: ApiModel,
  context: number | undefined,
): number | undefined {
  const budgetInThousands = /:(\d+)k-context$/.exec(model.id)?.[1];

  if (!budgetInThousands) {
    return model.free ? freeInputBudget : undefined;
  }

  const budget = new Decimal(budgetInThousands).mul(1_000);

  return context === undefined
    ? budget.toNumber()
    : Decimal.min(
        budget,
        new Decimal(context).minus(contextVariantReplyReserve),
      ).toNumber();
}

function mapLimit(model: ApiModel): ModelRecord["limit"] {
  const context = integerGreaterThanZero(model.context_window);
  const output = integerGreaterThanZero(model.max_output_tokens);
  const isPlaceholderOutput =
    context !== undefined &&
    output !== undefined &&
    placeholderOutputShare.mul(context).floor().lte(output);

  return compactObject({
    context,
    input: mapInputBudget(model, context),
    output: isPlaceholderOutput ? undefined : output,
  });
}

function mapChatInput(model: ApiModel): ModelModality[] | undefined {
  const listed = filterModalities(model.input_modalities);
  const capabilities = model.capabilities;

  if (!listed && typeof capabilities?.vision !== "boolean") {
    return undefined;
  }

  const supports = (
    modality: ModelModality,
    capability: boolean | null | undefined,
  ) => capability ?? listed?.includes(modality) ?? false;

  return filterModalities([
    "text",
    ...(supports("image", capabilities?.vision) ? ["image"] : []),
    ...(supports("audio", capabilities?.audio) ? ["audio"] : []),
    ...(supports("video", capabilities?.video) ? ["video"] : []),
    ...(supports("file", capabilities?.pdf) ? ["file"] : []),
  ]);
}

function mapModalities(model: ApiModel): ModelRecord["modalities"] {
  if (model.type !== "chat") {
    return modalitiesByType[model.type];
  }

  return compactObject({
    input: mapChatInput(model),
    output: filterModalities(model.output_modalities ?? ["text"]),
  });
}

export const literouterProvider: ProviderDefinition = {
  name: "literouter",
  outputDirectory: "data/providers/literouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);
    const response = await fetchJson("https://literouter.com/models", {
      schema: responseSchema,
      label: "LiteRouter models API error",
    });
    progress?.tick(`literouter.com/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const modalities = mapModalities(model);

      return compactObject({
        id: model.id,
        name: model.display_name ?? undefined,
        release_date: timestampFromDateInput(model.release_date),
        knowledge_cutoff: timestampFromDateInput(model.knowledge_cutoff),
        features: compactObject({
          attachment:
            model.type === "chat"
              ? hasAttachmentSupport(modalities?.input)
              : undefined,
          reasoning: model.capabilities?.reasoning ?? undefined,
          tool_call: model.capabilities?.tools ?? undefined,
          structured_output: model.capabilities?.structured_output ?? undefined,
          temperature: model.supported_parameters
            ? hasAnyString(model.supported_parameters, "temperature")
            : undefined,
        }),
        pricing: mapPricing(model),
        limit: mapLimit(model),
        modalities,
      });
    });
  },
};
