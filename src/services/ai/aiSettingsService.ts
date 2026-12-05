import { config } from "../../config/env";
import { getFreshSupabaseAuthToken } from "../supabase/client";

export type SarahAIProviderId = "gemini" | "groq" | "deepgram" | "elevenlabs" | "openai" | "cloudflare";
export type SarahAIServiceType = "llm" | "stt" | "tts";

export interface SarahAIManagedProviderConfig {
  providerId: SarahAIProviderId;
  serviceType: SarahAIServiceType;
  modelId: string;
  priority: number;
  generationConfig: SarahAIGenerationConfig;
  extraConfig: Record<string, unknown>;
  enabled: boolean;
  hasApiKey: boolean;
  lastTestedAt: string | null;
  lastTestStatus: "connected" | "failed" | null;
  updatedAt: string | null;
}

export interface SarahAIGenerationConfig {
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
}

export interface SarahAIProviderConfig {
  providerId: SarahAIProviderId;
  modelId: string;
  generationConfig: SarahAIGenerationConfig;
  enabled: boolean;
  hasApiKey: boolean;
  updatedAt: string | null;
}

export type SarahAIPrimaryProviders = Partial<Record<SarahAIServiceType, SarahAIProviderId>>;

export interface SarahAIProviderStatus {
  connected: boolean;
  error?: string;
  providerId?: SarahAIProviderId;
  modelId?: string;
}

type GatewayResponse<T> = {
  ok: boolean;
  error?: string;
} & T;

const gatewayUrl = () => {
  if (!config.supabaseUrl || !config.supabaseAnonKey) {
    throw new Error("SUPABASE_NOT_CONFIGURED");
  }
  return `${config.supabaseUrl.replace(/\/+$/, "")}/functions/v1/sarah-ai-settings`;
};

const invoke = async <T extends Record<string, unknown>>(
  action: string,
  payload: Record<string, unknown> = {},
): Promise<GatewayResponse<T>> => {
  const freshSession = await getFreshSupabaseAuthToken();
  if (!freshSession.token) throw new Error(freshSession.reason || "AUTH_SESSION_REQUIRED");

  let response: Response;
  try {
    response = await fetch(gatewayUrl(), {
      method: "POST",
      headers: {
        apikey: config.supabaseAnonKey,
        Authorization: `Bearer ${freshSession.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action, ...payload }),
      cache: "no-store",
    });
  } catch {
    throw new Error("AI_SETTINGS_NETWORK_ERROR");
  }

  let result: GatewayResponse<T>;
  try {
    result = await response.json() as GatewayResponse<T>;
  } catch {
    throw new Error("AI_SETTINGS_INVALID_RESPONSE");
  }
  if (!response.ok || result.ok !== true) {
    throw new Error(result.error || "AI_SETTINGS_REQUEST_FAILED");
  }
  return result;
};

export const aiSettingsService = {
  async read(): Promise<SarahAIProviderConfig | null> {
    const result = await invoke<{ config: SarahAIProviderConfig | null }>("read");
    return result.config;
  },

  async save(input: {
    providerId: SarahAIProviderId;
    modelId: string;
    generationConfig: SarahAIGenerationConfig;
    apiKey?: string;
  }): Promise<void> {
    await invoke<{ saved: boolean }>("save", {
      providerId: input.providerId,
      modelId: input.modelId.trim(),
      generationConfig: input.generationConfig,
      ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    });
  },

  async test(): Promise<SarahAIProviderStatus> {
    const result = await invoke<{
      connected: boolean;
      providerId?: SarahAIProviderId;
      modelId?: string;
      error?: string;
    }>("test");
    return {
      connected: result.connected === true,
      providerId: result.providerId,
      modelId: result.modelId,
      error: result.error,
    };
  },


  async listProviders(): Promise<SarahAIManagedProviderConfig[]> {
    const result = await invoke<{ providers: Array<Record<string, unknown>> }>("list_providers");
    return (result.providers || []).map((item) => ({
      providerId: String(item.provider_id) as SarahAIProviderId,
      serviceType: String(item.service_type) as SarahAIServiceType,
      modelId: String(item.model_id || ""),
      priority: Number(item.priority || 100),
      generationConfig: (item.generation_config || {}) as SarahAIGenerationConfig,
      extraConfig: item.extra_config && typeof item.extra_config === "object" ? item.extra_config as Record<string, unknown> : {},
      enabled: item.enabled === true,
      hasApiKey: item.has_api_key === true,
      lastTestedAt: typeof item.last_tested_at === "string" ? item.last_tested_at : null,
      lastTestStatus: item.last_test_status === "connected" || item.last_test_status === "failed" ? item.last_test_status : null,
      updatedAt: typeof item.updated_at === "string" ? item.updated_at : null,
    }));
  },

  async saveProvider(input: {
    providerId: SarahAIProviderId;
    serviceType: SarahAIServiceType;
    modelId: string;
    priority?: number;
    generationConfig?: SarahAIGenerationConfig;
    extraConfig?: Record<string, unknown>;
    apiKey?: string;
  }): Promise<void> {
    await invoke<{ saved: boolean }>("save_provider", {
      providerId: input.providerId,
      serviceType: input.serviceType,
      modelId: input.modelId.trim(),
      priority: input.priority ?? 100,
      generationConfig: input.generationConfig || {},
      extraConfig: input.extraConfig || {},
      ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    });
  },

  async testProvider(providerId: SarahAIProviderId, serviceType: SarahAIServiceType): Promise<SarahAIProviderStatus> {
    const result = await invoke<{ connected: boolean; providerId?: SarahAIProviderId; error?: string }>(
      "test_provider", { providerId, serviceType },
    );
    return { connected: result.connected === true, providerId: result.providerId, error: result.error };
  },

  async setProviderEnabled(providerId: SarahAIProviderId, serviceType: SarahAIServiceType, enabled: boolean, costApproved = false): Promise<void> {
    await invoke<{ enabled: boolean }>("set_provider_enabled", { providerId, serviceType, enabled, costApproved });
  },

  async deleteProvider(providerId: SarahAIProviderId, serviceType: SarahAIServiceType): Promise<void> {
    await invoke<{ deleted: boolean }>("delete_provider", { providerId, serviceType });
  },



  async listPrimaryProviders(): Promise<SarahAIPrimaryProviders> {
    const result = await invoke<{ preferences: Record<string, unknown> }>("list_primary_providers");
    const raw = result.preferences || {};
    const allowed = new Set<SarahAIProviderId>(["gemini", "groq", "deepgram", "elevenlabs", "openai", "cloudflare"]);
    const output: SarahAIPrimaryProviders = {};
    for (const serviceType of ["llm", "stt", "tts"] as const) {
      const providerId = raw[serviceType];
      if (typeof providerId === "string" && allowed.has(providerId as SarahAIProviderId)) {
        output[serviceType] = providerId as SarahAIProviderId;
      }
    }
    return output;
  },

  async setPrimaryProvider(serviceType: SarahAIServiceType, providerId: SarahAIProviderId): Promise<void> {
    await invoke<{ saved: boolean }>("set_primary_provider", { serviceType, providerId });
  },

  async clear(): Promise<void> {
    await invoke<{ cleared: boolean }>("clear");
  },
};
