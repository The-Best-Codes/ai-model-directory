import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import {
  filterModalities,
  hasAttachmentSupport,
  mergeModelLists,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiBaseUrl = "https://router.requesty.ai/v1";
const placeholderOutputShare = 0.9;
const daysOfWeek = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const hoursOfDay = Array.from(
  { length: 24 },
  (_, hour) => `${String(hour).padStart(2, "0")}:00`,
);

const scheduleGateSchema = z.object({
  date_after: z.string().optional(),
  date_before: z.string().optional(),
  daily_after: z.string().optional(),
  daily_before: z.string().optional(),
  days_of_week: z.array(z.string()).optional(),
});

const pricingAdjustmentSchema = z.object({
  multiplier: z.number(),
  when: z.array(scheduleGateSchema),
});

const chatModelSchema = z.object({
  id: z.string(),
  created: z.number().optional(),
  input_price: z.number().nullish(),
  output_price: z.number().nullish(),
  caching_price: z.number().nullish(),
  cached_price: z.number().nullish(),
  pricing_adjustments: z.array(pricingAdjustmentSchema).nullish(),
  context_window: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  supports_caching: z.boolean().optional(),
  supports_vision: z.boolean().optional(),
  supports_audio: z.boolean().optional(),
  supports_reasoning: z.boolean().optional(),
  supports_tool_calling: z.boolean().optional(),
  supports_image_generation: z.boolean().optional(),
  supports_output_json_schema: z.boolean().optional(),
  supports_output_text: z.boolean().optional(),
  open_weights: z.boolean().optional(),
  model_canonical_name: z.string().optional(),
});

const mediaModelSchema = z.object({
  api: z.string(),
  id: z.string(),
  hugging_face_id: z.string().optional(),
  input_types: z.array(z.string()).optional(),
  supports_audio: z.boolean().optional(),
  pricing: z.unknown(),
});

const mediaPricingSchema = z.object({
  input: z.number().optional(),
  input_text: z.number().optional(),
  input_token: z.number().optional(),
  input_audio: z.number().optional(),
  input_image: z.number().optional(),
  input_video: z.number().optional(),
  input_document: z.number().optional(),
  output: z.number().optional(),
  output_token: z.number().optional(),
  output_image: z.number().optional(),
  output_video: z.number().optional(),
});

const chatResponseSchema = z.object({ data: z.array(chatModelSchema).min(1) });
const allResponseSchema = z.object({ data: z.array(mediaModelSchema).min(1) });

type ScheduleGate = z.infer<typeof scheduleGateSchema>;
type ChatModel = z.infer<typeof chatModelSchema>;
type MediaModel = z.infer<typeof mediaModelSchema>;
type MediaPricing = z.infer<typeof mediaPricingSchema>;

function gateMatches(gate: ScheduleGate, now: Date, day: string, time: string) {
  return (
    (!gate.date_after || now >= new Date(gate.date_after)) &&
    (!gate.date_before || now < new Date(gate.date_before)) &&
    (!gate.daily_after || time >= gate.daily_after) &&
    (!gate.daily_before || time < gate.daily_before) &&
    (!gate.days_of_week || gate.days_of_week.includes(day))
  );
}

function mostCommonMultiplier(model: ChatModel, now: Date): number {
  const hoursByMultiplier = new Map<number, number>();

  for (const day of daysOfWeek) {
    for (const time of hoursOfDay) {
      const multiplier =
        model.pricing_adjustments?.find(({ when }) =>
          when.some((gate) => gateMatches(gate, now, day, time)),
        )?.multiplier ?? 1;

      hoursByMultiplier.set(
        multiplier,
        (hoursByMultiplier.get(multiplier) ?? 0) + 1,
      );
    }
  }

  return [...hoursByMultiplier].sort(([, a], [, b]) => b - a)[0]?.[0] ?? 1;
}

function chatPricing(model: ChatModel, now: Date): ModelRecord["pricing"] {
  const multiplier = mostCommonMultiplier(model, now);
  const price = (value: number | null | undefined) =>
    value === null || value === undefined
      ? undefined
      : pricePerMillion(new Decimal(value).mul(multiplier).toString());
  const cachePrice = (value: number | null | undefined) =>
    model.supports_caching === false || (value === 0 && model.input_price !== 0)
      ? undefined
      : price(value);

  return compactObject({
    input: price(model.input_price),
    output: price(model.output_price),
    cache_read: cachePrice(model.cached_price),
    cache_write: cachePrice(model.caching_price),
  });
}

function chatModalities(model: ChatModel) {
  const input: ModelModality[] = ["text"];
  const output: ModelModality[] = [];

  if (model.supports_vision || model.supports_image_generation) {
    input.push("image");
  }

  if (model.supports_audio) {
    input.push("audio");
  }

  if (model.supports_output_text !== false) {
    output.push("text");
  }

  if (model.supports_image_generation) {
    output.push("image");
  }

  return { input, output: output.length > 0 ? output : undefined };
}

function chatLimit(model: ChatModel): ModelRecord["limit"] {
  const context = integerGreaterThanZero(model.context_window);
  const output = integerGreaterThanZero(model.max_output_tokens);
  const isPlaceholder =
    context !== undefined &&
    output !== undefined &&
    new Decimal(output).gte(
      new Decimal(context).mul(placeholderOutputShare).floor(),
    );

  return compactObject({ context, output: isPlaceholder ? undefined : output });
}

function canonicalNamesWith(
  models: ChatModel[],
  field: "open_weights" | "supports_reasoning",
) {
  return new Set(
    models
      .filter((model) => model[field])
      .map((model) => model.model_canonical_name ?? model.id),
  );
}

function buildChatRecords(models: ChatModel[]): ModelRecord[] {
  const now = new Date();
  const openWeights = canonicalNamesWith(models, "open_weights");
  const reasoning = canonicalNamesWith(models, "supports_reasoning");

  return models.map((model) => {
    const canonicalName = model.model_canonical_name ?? model.id;
    const modalities = chatModalities(model);

    return compactObject({
      id: model.id,
      name: model.id,
      release_date: timestampFromUnixSeconds(model.created),
      open_weights: openWeights.has(canonicalName) || model.open_weights,
      features: compactObject({
        attachment: hasAttachmentSupport(modalities.input),
        reasoning:
          model.supports_reasoning === false && reasoning.has(canonicalName)
            ? undefined
            : model.supports_reasoning,
        tool_call: model.supports_tool_calling,
        structured_output: model.supports_output_json_schema,
      }),
      pricing: chatPricing(model, now),
      limit: chatLimit(model),
      modalities: compactObject(modalities),
    });
  });
}

function mediaModalities(
  model: MediaModel,
  pricing: MediaPricing,
): ModelRecord["modalities"] {
  switch (model.api) {
    case "embedding":
      return {
        input: filterModalities([
          ...(pricing.input_text === undefined ? [] : ["text"]),
          ...(pricing.input_image === undefined ? [] : ["image"]),
          ...(pricing.input_audio === undefined ? [] : ["audio"]),
          ...(pricing.input_video === undefined ? [] : ["video"]),
          ...(pricing.input_document === undefined ? [] : ["file"]),
        ]),
      };
    case "image":
      return {
        input: pricing.input_image === undefined ? ["text"] : ["text", "image"],
        output: ["image"],
      };
    case "video":
      return {
        input: filterModalities(model.input_types),
        output: model.supports_audio ? ["video", "audio"] : ["video"],
      };
    case "speech":
      return { input: ["text"], output: ["audio"] };
    case "transcription":
      return { input: ["audio"], output: ["text"] };
    case "decision":
      return { input: ["text"] };
    default:
      return undefined;
  }
}

function buildMediaRecord(model: MediaModel): ModelRecord {
  const pricing = mediaPricingSchema.parse(model.pricing);
  const paidPrice = (value: number | undefined) =>
    value ? pricePerMillion(value) : undefined;

  return compactObject({
    id: model.id,
    name: model.id,
    open_weights: model.hugging_face_id ? true : undefined,
    pricing: compactObject({
      input: paidPrice(
        pricing.input ?? pricing.input_text ?? pricing.input_token,
      ),
      input_audio: paidPrice(pricing.input_audio),
      output:
        model.api === "decision"
          ? pricePerMillion(pricing.output)
          : paidPrice(
              pricing.output_token ??
                pricing.output_image ??
                pricing.output_video,
            ),
    }),
    modalities: mediaModalities(model, pricing),
  });
}

export const requestyProvider: ProviderDefinition = {
  name: "requesty",
  outputDirectory: "data/providers/requesty/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const fetchChatModels = async (path: string) => {
      const response = await fetchJson(`${apiBaseUrl}/${path}`, {
        schema: chatResponseSchema,
        label: "Requesty API error",
      });

      progress?.tick(
        `router.requesty.ai/v1/${path} (${response.data.length})`,
        true,
      );

      return response.data;
    };

    const chatModels = await fetchChatModels("models");
    const managedPolicies = await fetchChatModels("models/managed");
    const allModels = await fetchJson(`${apiBaseUrl}/models/all`, {
      schema: allResponseSchema,
      label: "Requesty API error",
    });
    const mediaModels = allModels.data.filter((model) => model.api !== "chat");

    progress?.tick(
      `router.requesty.ai/v1/models/all (${mediaModels.length} non-chat)`,
      true,
    );

    return mergeModelLists(
      buildChatRecords([...chatModels, ...managedPolicies]),
      mediaModels.map(buildMediaRecord),
    );
  },
};
