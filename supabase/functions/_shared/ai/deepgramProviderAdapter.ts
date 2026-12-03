import type { AIProviderAdapter, AIProviderProfile, AIProviderConnectionResult } from "./providerTypes.ts";

export const deepgramProviderAdapter: AIProviderAdapter = {
  id: "deepgram",
  displayName: "Deepgram",
  capabilities: { text: false, structuredOutput: false, functionCalling: false, audioInput: "unsupported", stt: true, tts: true },
  validateModelId(modelId: string) {
    return /^[A-Za-z0-9._-]{1,80}$/.test(modelId);
  },
  async testConnection(profile: AIProviderProfile, apiKey: string): Promise<AIProviderConnectionResult> {
    if (!apiKey || !this.validateModelId(profile.modelId)) return { connected: false, error: "INVALID_PROVIDER_CONFIGURATION" };
    const timeoutMs = Math.min(Math.max(profile.generationConfig.timeoutMs ?? 10000, 3000), 20000);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch("https://api.deepgram.com/v1/projects", {
        headers: { Authorization: `Token ${apiKey}` },
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) return { connected: false, error: "DEEPGRAM_API_KEY_REJECTED" };
      if (response.status === 429) return { connected: false, error: "DEEPGRAM_QUOTA_OR_RATE_LIMIT" };
      if (!response.ok) return { connected: false, error: response.status >= 500 ? "DEEPGRAM_PROVIDER_UNAVAILABLE" : "DEEPGRAM_CONNECTION_FAILED" };
      return { connected: true };
    } catch (error) {
      return { connected: false, error: error instanceof DOMException && error.name === "AbortError" ? "DEEPGRAM_CONNECTION_TIMEOUT" : "DEEPGRAM_CONNECTION_FAILED" };
    } finally { clearTimeout(timeout); }
  },
};
