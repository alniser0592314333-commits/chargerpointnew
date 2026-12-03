import { geminiProviderAdapter } from "./geminiProviderAdapter.ts";
import { groqProviderAdapter } from "./groqProviderAdapter.ts";
import type { AIProviderAdapter } from "./providerTypes.ts";

const adapters: ReadonlyMap<string, AIProviderAdapter> = new Map([
  [geminiProviderAdapter.id, geminiProviderAdapter],
  [groqProviderAdapter.id, groqProviderAdapter],
]);

export const getAIProviderAdapter = (providerId: string): AIProviderAdapter | null =>
  adapters.get(providerId) ?? null;

export const listAIProviderAdapters = (): AIProviderAdapter[] =>
  Array.from(adapters.values());
