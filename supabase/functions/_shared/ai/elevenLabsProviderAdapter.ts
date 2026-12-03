import type { AIProviderAdapter, AIProviderProfile, AIProviderConnectionResult } from "./providerTypes.ts";

export const elevenLabsProviderAdapter: AIProviderAdapter = {
  id: "elevenlabs",
  displayName: "ElevenLabs",
  capabilities: { text: false, structuredOutput: false, functionCalling: false, audioInput: "unsupported", stt: true, tts: true },
  validateModelId(modelId: string) { return /^[A-Za-z0-9._-]{1,80}$/.test(modelId); },
  async testConnection(_profile: AIProviderProfile, apiKey: string): Promise<AIProviderConnectionResult> {
    if (!apiKey) return { connected: false, error: "INVALID_PROVIDER_CONFIGURATION" };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch("https://api.elevenlabs.io/v1/user", {
        headers: { "xi-api-key": apiKey },
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) return { connected: false, error: "ELEVENLABS_API_KEY_REJECTED" };
      if (response.status === 429) return { connected: false, error: "ELEVENLABS_QUOTA_OR_RATE_LIMIT" };
      if (!response.ok) return { connected: false, error: response.status >= 500 ? "ELEVENLABS_PROVIDER_UNAVAILABLE" : "ELEVENLABS_CONNECTION_FAILED" };
      return { connected: true };
    } catch (error) {
      return { connected: false, error: error instanceof DOMException && error.name === "AbortError" ? "ELEVENLABS_CONNECTION_TIMEOUT" : "ELEVENLABS_CONNECTION_FAILED" };
    } finally { clearTimeout(timeout); }
  },
};
