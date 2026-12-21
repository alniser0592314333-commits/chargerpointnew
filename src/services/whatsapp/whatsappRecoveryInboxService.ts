import { config } from "../../config/env";
import { getFreshSupabaseAuthToken } from "../supabase/client";

export type WhatsAppRecoveryConversation = {
  id: string; customerId: string; status: "OPEN" | "CLOSED"; lastMessageAt: string | null;
  customerName: string | null; customerPhone: string | null;
  lastMessage: { body: string; deliveryStatus: string; createdAt: string } | null;
  messageCount: number;
};
export type WhatsAppRecoveryMessage = {
  id: string; direction: "SYSTEM" | "OUTBOUND"; message_type: "RECOVERY_REQUEST" | "RECOVERY_CODE";
  body: string; delivery_status: string; created_at: string; updated_at: string;
};
const endpoint = () => {
  if (!config.supabaseUrl || !config.supabaseAnonKey) throw new Error("SUPABASE_NOT_CONFIGURED");
  return `${config.supabaseUrl.replace(/\/+$/, "")}/functions/v1/whatsapp-recovery-inbox`;
};
const invoke = async <T,>(action: string, payload: Record<string, unknown> = {}): Promise<T> => {
  const session = await getFreshSupabaseAuthToken();
  if (!session.token) throw new Error(session.reason || "AUTH_SESSION_REQUIRED");
  let response: Response;
  try {
    response = await fetch(endpoint(), {
      method: "POST",
      headers: { apikey: config.supabaseAnonKey, Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...payload }), cache: "no-store",
    });
  } catch { throw new Error("WHATSAPP_INBOX_NETWORK_ERROR"); }
  const result = await response.json().catch(() => null) as ({ ok?: boolean; error?: string } & T) | null;
  if (!response.ok || !result || result.ok !== true) throw new Error(result?.error || "WHATSAPP_INBOX_REQUEST_FAILED");
  return result;
};
export const whatsappRecoveryInboxService = {
  list: async () => (await invoke<{ conversations: WhatsAppRecoveryConversation[] }>("list")).conversations || [],
  messages: async (conversationId: string) => invoke<{
    conversation: { id: string; customerId: string; status: string; customerName: string | null; customerPhone: string | null };
    messages: WhatsAppRecoveryMessage[];
  }>("messages", { conversationId }),
};
