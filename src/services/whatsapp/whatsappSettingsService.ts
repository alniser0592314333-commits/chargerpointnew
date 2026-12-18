import { config } from "../../config/env";
import { getFreshSupabaseAuthToken } from "../supabase/client";

export interface WhatsAppRecoverySettingsStatus {
  configured: boolean;
  updatedAt: string | null;
  phoneNumberId: string;
  graphApiVersion: string;
  templateName: string;
  templateLanguage: string;
  hasAccessToken: boolean;
  hasWebhookVerifyToken: boolean;
  hasAppSecret: boolean;
}

const endpoint = () => {
  if (!config.supabaseUrl || !config.supabaseAnonKey) throw new Error("SUPABASE_NOT_CONFIGURED");
  return `${config.supabaseUrl.replace(/\/+$/, "")}/functions/v1/whatsapp-settings`;
};

const invoke = async <T,>(action: string, payload: Record<string, unknown> = {}): Promise<T> => {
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
    throw new Error("WHATSAPP_SETTINGS_NETWORK_ERROR");
  }
  const result = await response.json().catch(() => null) as ({ ok?: boolean; error?: string } & T) | null;
  if (!response.ok || !result || result.ok !== true) throw new Error(result?.error || "WHATSAPP_SETTINGS_REQUEST_FAILED");
  return result;
};

export const whatsappSettingsService = {
  read: async () => {
    const result = await invoke<{ config: WhatsAppRecoverySettingsStatus }>("read");
    return result.config;
  },
  saveWebhookToken: async (token: string) => {
    await invoke<{ saved: boolean }>("save_webhook_token", { webhookVerifyToken: token });
  },
  save: async (input: {
    accessToken?: string;
    phoneNumberId: string;
    graphApiVersion: string;
    templateName: string;
    templateLanguage: string;
    webhookVerifyToken?: string;
    appSecret?: string;
  }) => {
    await invoke<{ saved: boolean }>("save", input);
  },
};
