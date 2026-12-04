import type { AIProviderAdapter, AIProviderProfile, AIProviderConnectionResult } from "./providerTypes.ts";

export const openAIProviderAdapter: AIProviderAdapter = {
  id: "openai",
  displayName: "OpenAI",
  capabilities: { text: true, structuredOutput: true, functionCalling: true, audioInput: "model-dependent", stt: true, tts: true },
  validateModelId(modelId: string) { return /^[A-Za-z0-9._:-]{1,100}$/.test(modelId); },
  async testConnection(profile: AIProviderProfile, apiKey: string): Promise<AIProviderConnectionResult> {
    if (!apiKey) return { connected: false, error: "INVALID_PROVIDER_CONFIGURATION" };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch("https://api.openai.com/v1/models", {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) return { connected: false, error: "OPENAI_API_KEY_REJECTED" };
      if (response.status === 429) return { connected: false, error: "OPENAI_QUOTA_OR_RATE_LIMIT" };
      if (!response.ok) return { connected: false, error: response.status >= 500 ? "OPENAI_PROVIDER_UNAVAILABLE" : "OPENAI_CONNECTION_FAILED" };
      const payload = await response.json().catch(() => null) as { data?: Array<{ id?: string }> } | null;
      const models = Array.isArray(payload?.data) ? payload.data : [];
      if (models.length && !models.some((model) => model.id === profile.modelId)) {
        return { connected: false, error: "OPENAI_MODEL_NOT_FOUND" };
      }
      return { connected: true };
    } catch (error) {
      return { connected: false, error: error instanceof DOMException && error.name === "AbortError" ? "OPENAI_CONNECTION_TIMEOUT" : "OPENAI_CONNECTION_FAILED" };
    } finally { clearTimeout(timeout); }
  },
};
