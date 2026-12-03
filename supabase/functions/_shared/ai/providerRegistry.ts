import { geminiProviderAdapter } from "./geminiProviderAdapter.ts";
import { groqProviderAdapter } from "./groqProviderAdapter.ts";
import { deepgramProviderAdapter } from "./deepgramProviderAdapter.ts";
import { elevenLabsProviderAdapter } from "./elevenLabsProviderAdapter.ts";
import { openAIProviderAdapter } from "./openAIProviderAdapter.ts";
import { cloudflareProviderAdapter } from "./cloudflareProviderAdapter.ts";
import type { AIProviderAdapter } from "./providerTypes.ts";

const adapters: ReadonlyMap<string, AIProviderAdapter> = new Map([
  [geminiProviderAdapter.id, geminiProviderAdapter],
  [groqProviderAdapter.id, groqProviderAdapter],
  [deepgramProviderAdapter.id, deepgramProviderAdapter],
  [elevenLabsProviderAdapter.id, elevenLabsProviderAdapter],
  [openAIProviderAdapter.id, openAIProviderAdapter],
  [cloudflareProviderAdapter.id, cloudflareProviderAdapter],
]);

export const getAIProviderAdapter = (providerId: string): AIProviderAdapter | null =>
  adapters.get(providerId) ?? null;

export const listAIProviderAdapters = (): AIProviderAdapter[] =>
  Array.from(adapters.values());
