import { z } from "zod";

import { parseScaledNumber } from "../lib/docs.ts";
import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { nonNegativeNumber } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  blurb: z.string().nullish(),
  input: z.number().nullish(),
  output: z.number().nullish(),
  cached_input: z.number().nullish(),
  vision: z.boolean().nullish(),
  until: z.string().nullish(),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z.object({
  currency: z.literal("USD"),
  unit: z.literal("per 1M tokens"),
  models: z.array(apiModelSchema).min(1),
});

function hasEnded(model: ApiModel): boolean {
  return Date.parse(`${model.until}T23:59:59Z`) < Date.now();
}

function contextLimit(model: ApiModel): number | undefined {
  const context = model.blurb?.match(/([\d.]+\s*[KM]) context\b/i)?.[1];

  return context ? parseScaledNumber(context) : undefined;
}

export const cloudcodeProvider: ProviderDefinition = {
  name: "cloudcode",
  outputDirectory: "data/providers/cloudcode/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://cloudcode.one/models.json", {
      schema: responseSchema,
      label: "CloudCode.ONE API error",
    });

    progress?.tick(
      `cloudcode.one/models.json (${response.models.length})`,
      true,
    );

    if (!response.models.some(contextLimit)) {
      throw new Error("CloudCode.ONE API error: no context windows found");
    }

    const models = response.models.filter((model) => !hasEnded(model));

    return models.map((model) =>
      compactObject({
        id: model.id,
        name: model.id,
        features: compactObject({
          attachment: model.vision ?? undefined,
          reasoning: /\breasoning\b/i.test(model.blurb ?? "") || undefined,
        }),
        limit: compactObject({ context: contextLimit(model) }),
        pricing: compactObject({
          input: nonNegativeNumber(model.input),
          output: nonNegativeNumber(model.output),
          cache_read: nonNegativeNumber(model.cached_input),
        }),
        modalities: {
          input: model.vision
            ? ["text" as const, "image" as const]
            : ["text" as const],
          output: ["text" as const],
        },
      }),
    );
  },
};
