import { z } from "zod";

import { markdownTables } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const chatEndpoint = "/v1/chat/completions";
const modelDocsUrl = "https://sidehop.com/docs/models.md";

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number().nullish(),
  context_length: z.number().nullish(),
  endpoint: z.string().nullish(),
  pricing: z
    .object({
      input: z.number().nullish(),
      cached_input: z.number().nullish(),
      output: z.number().nullish(),
    })
    .nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  capabilities: z
    .object({
      tool_calls: z.boolean().nullish(),
    })
    .nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

function parseModelDocs(text: string) {
  const [baseSection = "", uncensoredSection = ""] = text.split(
    /^### Uncensored models$/m,
  );
  const parseSection = (section: string, uncensored: boolean) =>
    markdownTables(section)
      .filter(([header]) => header?.[0] === "Model ID")
      .flatMap((table) => table.slice(1))
      .map(
        ([id = "", name, purpose = ""]) =>
          [
            id,
            { name, uncensored, readsImages: /\bimages in\b/i.test(purpose) },
          ] as const,
      );
  const baseModels = parseSection(baseSection, false);
  const uncensoredModels = parseSection(uncensoredSection, true);

  if (baseModels.length === 0 || uncensoredModels.length === 0) {
    throw new Error("Sidehop model documentation tables were not found");
  }

  return new Map([...baseModels, ...uncensoredModels]);
}

export const sidehopProvider: ProviderDefinition = {
  name: "sidehop",
  outputDirectory: "data/providers/sidehop/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.sidehop.com/v1/models", {
      schema: responseSchema,
      label: "Sidehop API error",
    });

    const models = response.data.filter(
      (model) => (model.endpoint ?? chatEndpoint) === chatEndpoint,
    );

    progress?.tick(`api.sidehop.com/v1/models (${models.length})`, true);

    const docs = parseModelDocs(
      await fetchText(modelDocsUrl, { label: "Sidehop model docs error" }),
    );

    progress?.tick(`sidehop.com/docs/models.md (${docs.size})`, true);

    return models.map((model) => {
      const parameters = model.supported_parameters;
      const documented = docs.get(model.id);

      return compactObject({
        id: model.id,
        name: documented?.name || model.id,
        release_date: documented?.uncensored
          ? undefined
          : timestampFromUnixSeconds(model.created),
        features: compactObject({
          attachment: documented?.readsImages || undefined,
          tool_call:
            model.capabilities?.tool_calls ??
            hasAnyString(parameters, "tools", "tool_choice"),
          structured_output: hasAnyString(parameters, "response_format"),
          temperature: hasAnyString(parameters, "temperature"),
        }),
        pricing: compactObject({
          input: nonNegativeNumber(model.pricing?.input),
          output: nonNegativeNumber(model.pricing?.output),
          cache_read: nonNegativeNumber(model.pricing?.cached_input),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
        }),
        modalities: documented?.readsImages
          ? { input: ["text", "image"], output: ["text"] }
          : undefined,
      });
    });
  },
};
