import type { AIProviderAdapter, AIProviderProfile, AIProviderConnectionResult } from "./providerTypes.ts";

export const cloudflareProviderAdapter: AIProviderAdapter = {
  id: "cloudflare",
  displayName: "Cloudflare Workers AI",
  capabilities: { text: false, structuredOutput: false, functionCalling: false, audioInput: "unsupported", stt: true },
  validateModelId(modelId: string) {
    return /^@cf\/[A-Za-z0-9._/-]{1,110}$/.test(modelId) && !modelId.includes("..");
  },
  async testConnection(profile: AIProviderProfile, apiToken: string): Promise<AIProviderConnectionResult> {
    const accountId = typeof profile.extraConfig?.accountId === "string" ? profile.extraConfig.accountId : "";
    if (!apiToken || !/^[a-f0-9]{32}$/.test(accountId) || !this.validateModelId(profile.modelId)) {
      return { connected: false, error: "INVALID_PROVIDER_CONFIGURATION" };
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${encodeURIComponent(profile.modelId)}`,
        { method: "POST", headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ audio: "" }), signal: controller.signal },
      );
      if (response.status === 401 || response.status === 403) return { connected: false, error: "CLOUDFLARE_API_TOKEN_REJECTED" };
      if (response.status === 429) return { connected: false, error: "CLOUDFLARE_QUOTA_OR_RATE_LIMIT" };
      // A validation response still proves that credentials and account routing were accepted.
      if (response.status === 400 || response.status === 422) return { connected: true };
      if (!response.ok) return { connected: false, error: response.status >= 500 ? "CLOUDFLARE_PROVIDER_UNAVAILABLE" : "CLOUDFLARE_CONNECTION_FAILED" };
      return { connected: true };
    } catch (error) {
      return { connected: false, error: error instanceof DOMException && error.name === "AbortError" ? "CLOUDFLARE_CONNECTION_TIMEOUT" : "CLOUDFLARE_CONNECTION_FAILED" };
    } finally { clearTimeout(timeout); }
  },
};
