import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ProviderDefinition } from "./types.ts";

const textChatNames = new Map([
  ["google-gemini-3-5-flash", "Google: Gemini 3.5 Flash"],
  ["google-gemini-3-5-flash-lite", "Google: Gemini 3.5 Flash Lite"],
  ["google-gemini-4-neon", "Google: Gemini 4 Neon"],
  ["openai-gpt-5-4-mini", "OpenAI: GPT-5.4 Mini"],
  ["openai-gpt-5-4-nano", "OpenAI: GPT-5.4 Nano"],
  ["openai-gpt-5-5", "OpenAI: GPT-5.5"],
  ["openai-gpt-6-2-sol", "OpenAI: GPT-6.2 Sol"],
]);

const price = z.number().finite().nonnegative();
const modelSchema = z.object({
  listed: z.boolean(),
  endpoint: z.string(),
  input: price.optional(),
  output: price.optional(),
  cache_read: price.optional(),
  cache_write: price.optional(),
  threshold_tokens: z.number().nullish(),
  above_threshold: z.unknown().optional(),
});

const responseSchema = z.object({
  currency: z.literal("USD"),
  text_unit: z.literal("million_tokens"),
  text_models: z.record(z.string().min(1), modelSchema),
});

export const deftrouterProvider: ProviderDefinition = {
  name: "deftrouter",
  outputDirectory: "data/providers/deftrouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);
    const response = await fetchJson("https://api.deftrouter.com/v1/pricing", {
      schema: responseSchema,
      label: "Deftrouter pricing API error",
    });
    const models = Object.entries(response.text_models)
      .filter(
        ([, model]) =>
          model.listed && model.endpoint === "/v1/chat/completions",
      )
      .map(([id, model]) => {
        const pricing = compactObject({
          input: model.input,
          output: model.output,
          cache_read: model.cache_read,
          cache_write: model.cache_write,
        });
        const flat =
          model.threshold_tokens == null && model.above_threshold == null;
        const name = textChatNames.get(id);
        return compactObject({
          id,
          name: name ?? id,
          modalities: name
            ? { input: ["text" as const], output: ["text" as const] }
            : undefined,
          features: name
            ? {
                attachment: false,
                tool_call: false,
                structured_output: false,
                temperature: false,
              }
            : undefined,
          pricing: flat && Object.keys(pricing).length ? pricing : undefined,
        });
      });
    if (!models.length)
      throw new Error("Deftrouter returned no listed chat models");
    progress?.tick(`api.deftrouter.com/v1/pricing (${models.length})`, true);
    return models;
  },
};
