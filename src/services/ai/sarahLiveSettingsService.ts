import { config } from "../../config/env";
import { getFreshSupabaseAuthToken } from "../supabase/client";

export type SarahLiveProviderConfig = {
  providerId: "gemini_live";
  modelId: "gemini-live-1";
  enabled: boolean;
  hasApiKey: boolean;
  lastTestedAt: string | null;
  lastTestStatus: "connected" | "failed" | null;
  updatedAt: string | null;
};

const endpoint = () => {
  if (!config.supabaseUrl || !config.supabaseAnonKey) throw new Error("SUPABASE_NOT_CONFIGURED");
  return `${config.supabaseUrl.replace(/\/+$/, "")}/functions/v1/sarah-live-settings`;
};

const invoke = async <T>(action: string, payload: Record<string, unknown> = {}): Promise<T> => {
  const session = await getFreshSupabaseAuthToken();
  if (!session.token) throw new Error(session.reason || "AUTH_SESSION_REQUIRED");
  let response: Response;
  try {
    response = await fetch(endpoint(), {
      method: "POST",
      headers: {
        apikey: config.supabaseAnonKey,
        Authorization: `Bearer ${session.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action, ...payload }),
      cache: "no-store",
    });
  } catch {
    throw new Error("SARAH_LIVE_SETTINGS_NETWORK_ERROR");
  }
  const result = await response.json().catch(() => null) as ({ ok?: boolean; error?: string } & Record<string, unknown>) | null;
  if (!response.ok || result?.ok !== true) throw new Error(result?.error || "SARAH_LIVE_SETTINGS_FAILED");
  return result as T;
};

const normalizeConfig = (value: unknown): SarahLiveProviderConfig | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  return {
    providerId: "gemini_live",
    modelId: "gemini-live-1",
    enabled: row.enabled === true,
    hasApiKey: row.has_api_key === true,
    lastTestedAt: typeof row.last_tested_at === "string" ? row.last_tested_at : null,
    lastTestStatus: row.last_test_status === "connected" || row.last_test_status === "failed" ? row.last_test_status : null,
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : null,
  };
};

export const sarahLiveSettingsService = {
  async read(): Promise<SarahLiveProviderConfig | null> {
    const result = await invoke<{ config?: unknown }>("read");
    return normalizeConfig(result.config);
  },
  async save(apiKey?: string): Promise<void> {
    await invoke("save", { modelId: "gemini-live-1", ...(apiKey ? { apiKey } : {}) });
  },
  async test(): Promise<void> {
    const result = await invoke<{ connected?: boolean }>("test");
    if (result.connected !== true) throw new Error("SARAH_LIVE_PROVIDER_UNAVAILABLE");
  },
  async setEnabled(enabled: boolean): Promise<void> {
    await invoke("enable", { enabled });
  },
  async delete(): Promise<void> {
    await invoke("delete");
  },
};
