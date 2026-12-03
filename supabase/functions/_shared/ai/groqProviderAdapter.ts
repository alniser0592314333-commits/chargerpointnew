import type {
  AIProviderAdapter,
  AIProviderProfile,
  AIProviderConnectionResult,
} from "./providerTypes.ts";

const GROQ_API_BASE = "https://api.groq.com/openai/v1";

export const groqProviderAdapter: AIProviderAdapter = {
  id: "groq",
  displayName: "Groq",
  capabilities: {
    text: true,
    structuredOutput: true,
    functionCalling: true,
    audioInput: "unsupported",
  },
  validateModelId(modelId: string) {
    return /^[A-Za-z0-9._:/-]{1,128}$/.test(modelId)
      && !modelId.includes("..")
      && !modelId.startsWith("/")
      && !modelId.endsWith("/");
  },
  async testConnection(
    profile: AIProviderProfile,
    apiKey: string,
  ): Promise<AIProviderConnectionResult> {
    if (!this.validateModelId(profile.modelId) || !apiKey) {
      return { connected: false, error: "INVALID_PROVIDER_CONFIGURATION" };
    }
    const timeoutMs = Math.min(
      Math.max(Number(profile.generationConfig.timeoutMs || 10000), 3000),
      30000,
    );
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(
        `${GROQ_API_BASE}/models`,
        { method: "GET", headers: { Authorization: `Bearer ${apiKey}` }, signal: controller.signal },
      );
      if (response.status === 401 || response.status === 403) {
        return { connected: false, error: "GROQ_API_KEY_REJECTED" };
      }
      if (response.status === 404) return { connected: false, error: "GROQ_MODEL_NOT_FOUND" };
      if (response.status === 429) return { connected: false, error: "GROQ_QUOTA_OR_RATE_LIMIT" };
      if (!response.ok) return { connected: false, error: response.status >= 500 ? "GROQ_PROVIDER_UNAVAILABLE" : "GROQ_CONNECTION_FAILED" };
      const payload = await response.json().catch(() => null) as { data?: Array<{ id?: string }> } | null;
      const models = Array.isArray(payload?.data) ? payload.data : [];
      if (models.length && !models.some((model) => model.id === profile.modelId)) {
        return { connected: false, error: "GROQ_MODEL_NOT_FOUND" };
      }
      return { connected: true };
    } catch (error) {
      return {
        connected: false,
        error: error instanceof DOMException && error.name === "AbortError"
          ? "GROQ_CONNECTION_TIMEOUT"
          : "GROQ_CONNECTION_FAILED",
      };
    } finally {
      clearTimeout(timeout);
    }
  },
};
