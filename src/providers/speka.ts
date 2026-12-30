import * as cheerio from "cheerio";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const responseSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string(),
        category: z.string(),
        endpoint: z.string(),
        context_window: z.number(),
        pricing: z.object({
          input_per_1m: z.number().nullable(),
          output_per_1m: z.number().nullable(),
        }),
      }),
    )
    .min(1),
});

export const spekaProvider: ProviderDefinition = {
  name: "speka",
  outputDirectory: "data/providers/speka/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);
    const response = await fetchJson("https://speka.me/v1/models", {
      schema: responseSchema,
      label: "speka models API error",
    });
    progress?.tick(
      `https://speka.me/v1/models (${response.data.length})`,
      true,
    );
    const html = await fetchText("https://speka.me/models", {
      label: "Speka model catalog error",
    });
    const $ = cheerio.load(html);
    const names = new Map<string, string>();
    $(".model-id code").each((_, element) => {
      const card = $(element).parent().parent();
      names.set($(element).text().trim(), card.find("h3").text().trim());
    });
    if (response.data.some((model) => !names.get(model.id)))
      throw new Error("Speka API and model catalog disagree");
    progress?.tick(`speka.me/models (${names.size})`, true);
    return response.data.map((model) => {
      const image = ["image", "images"].includes(model.endpoint);
      const chat = model.endpoint === "chat";
      const input = filterModalities(
        model.category === "vision" ? ["text", "image"] : ["text"],
      );
      const output = filterModalities(
        image ? ["image"] : chat ? ["text"] : undefined,
      );
      return compactObject({
        id: model.id,
        name: names.get(model.id),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_window),
        }),
        modalities: compactObject({ input, output }),
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: model.category === "reasoning" ? true : undefined,
          temperature: chat ? true : undefined,
        }),
        pricing: !image
          ? compactObject({
              input: model.pricing.input_per_1m ?? undefined,
              output: model.pricing.output_per_1m ?? undefined,
            })
          : undefined,
      });
    });
  },
};
