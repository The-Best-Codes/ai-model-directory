import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAttachmentSupport,
  hasAnyString,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  description: z.string().nullish(),
  min_plan: z.string().nullish(),
  context_window: z.number().optional(),
  capabilities: z.array(z.string()).optional(),
  pricing: z.object({ prompt: z.string(), completion: z.string() }),
});
const responseSchema = z.object({
  text: z.array(modelSchema).min(1),
  image: z.array(modelSchema),
  submodels: z.array(modelSchema),
});

const placeholderImageContext = 128_000;

function parseReleaseDate(description: string | null | undefined) {
  const match = description?.match(
    /lanzad[oa] (?:el )?(\d{2})\/(\d{2})\/(\d{4})/,
  );

  return match
    ? timestampFromDateInput(`${match[3]}-${match[2]}-${match[1]}`)
    : undefined;
}

export const zyloProvider: ProviderDefinition = {
  name: "zylo",
  outputDirectory: "data/providers/zylo/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);
    const response = await fetchJson("https://api.zyloai.net/v1/models", {
      schema: responseSchema,
      label: "Zylo models API error",
    });
    const models = [
      ...response.text.map((model) => ({ model, image: false })),
      ...response.image.map((model) => ({ model, image: true })),
      ...response.submodels.map((model) => ({ model, image: false })),
    ];
    const byId = new Map(models.map((entry) => [entry.model.id, entry]));
    progress?.tick(`api.zyloai.net/v1/models (${byId.size})`, true);
    return [...byId.values()].map(({ model, image }) => {
      const capabilities = model.capabilities;
      const input = capabilities
        ? filterModalities([
            "text",
            ...(hasAnyString(capabilities, "vision") ||
            (image && hasAnyString(capabilities, "edit"))
              ? ["image"]
              : []),
          ])
        : undefined;
      return compactObject({
        id: model.id,
        name: model.name,
        release_date: parseReleaseDate(model.description),
        limit: compactObject({
          context:
            image && model.context_window === placeholderImageContext
              ? undefined
              : integerGreaterThanZero(model.context_window),
        }),
        modalities: compactObject({
          input,
          output: image ? ["image" as const] : ["text" as const],
        }),
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning:
            hasAnyString(capabilities, "reasoning", "include_reasoning") ||
            undefined,
          tool_call:
            hasAnyString(capabilities, "tool-use", "tools", "tool_choice") ||
            undefined,
        }),
        pricing:
          image || model.min_plan === "CUSTOM"
            ? undefined
            : compactObject({
                input: pricePerMillion(model.pricing.prompt),
                output: pricePerMillion(model.pricing.completion),
              }),
      });
    });
  },
};
