import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};
const respond = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });
const isSuperAdmin = (value: unknown) =>
  String(value || "").trim().toUpperCase().replace(/\s+/g, "_") === "SUPER_ADMIN";

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return respond(405, { ok: false, error: "METHOD_NOT_ALLOWED" });

  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("auth_supabase_secret_key") || "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY") || "";
  if (!url || !serviceKey || !anonKey) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });

  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() || "";
  if (!bearer || bearer === anonKey) return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });

  const caller = createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${bearer}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await caller.auth.getUser(bearer);
  if (authError || !authData.user) return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });

  const { data: profileData, error: profileError } = await caller.rpc("get_current_admin_profile");
  const profile = Array.isArray(profileData) ? profileData[0] : profileData;
  if (profileError || !profile || profile.is_admin !== true ||
      profile.is_active !== true || profile.auth_user_id !== authData.user.id) {
    return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });
  }
  const permissions = Array.isArray(profile.permissions) ? profile.permissions : [];
  if (!isSuperAdmin(profile.role) && !permissions.includes("settings:manage")) {
    return respond(403, { ok: false, error: "WHATSAPP_INBOX_PERMISSION_REQUIRED" });
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return respond(400, { ok: false, error: "INVALID_REQUEST" });
  const action = typeof body.action === "string" ? body.action : "";
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  if (action === "list") {
    const { data, error } = await admin.from("customer_whatsapp_conversations")
      .select("id,customer_id,status,last_message_at,created_at,customers!inner(name,phone),customer_whatsapp_messages(id,body,message_type,delivery_status,created_at)")
      .eq("channel", "WHATSAPP").eq("purpose", "ACCOUNT_RECOVERY")
      .order("last_message_at", { ascending: false, nullsFirst: false }).limit(100);
    if (error) return respond(503, { ok: false, error: "WHATSAPP_INBOX_UNAVAILABLE" });
    const conversations = (data || []).map((row: Record<string, unknown>) => {
      const customer = Array.isArray(row.customers) ? row.customers[0] : row.customers;
      const messages = Array.isArray(row.customer_whatsapp_messages)
        ? [...row.customer_whatsapp_messages].sort((a: Record<string, unknown>, b: Record<string, unknown>) =>
            String(a.created_at || "").localeCompare(String(b.created_at || "")))
        : [];
      const last = messages.length ? messages[messages.length - 1] as Record<string, unknown> : null;
      return {
        id: row.id, customerId: row.customer_id, status: row.status, lastMessageAt: row.last_message_at,
        customerName: customer && typeof customer === "object" ? (customer as Record<string, unknown>).name : null,
        customerPhone: customer && typeof customer === "object" ? (customer as Record<string, unknown>).phone : null,
        lastMessage: last ? { body: last.body, deliveryStatus: last.delivery_status, createdAt: last.created_at } : null,
        messageCount: messages.length,
      };
    });
    return respond(200, { ok: true, conversations });
  }

  if (action === "messages") {
    const id = typeof body.conversationId === "string" ? body.conversationId : "";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      return respond(400, { ok: false, error: "INVALID_REQUEST" });
    }
    const { data: conversation, error: conversationError } = await admin.from("customer_whatsapp_conversations")
      .select("id,customer_id,status,customers!inner(name,phone)").eq("id", id).maybeSingle();
    if (conversationError || !conversation) return respond(404, { ok: false, error: "CONVERSATION_NOT_FOUND" });
    const { data: messages, error: messagesError } = await admin.from("customer_whatsapp_messages")
      .select("id,direction,message_type,body,delivery_status,created_at,updated_at")
      .eq("conversation_id", id).order("created_at", { ascending: true }).limit(200);
    if (messagesError) return respond(503, { ok: false, error: "WHATSAPP_INBOX_UNAVAILABLE" });
    const customer = Array.isArray(conversation.customers) ? conversation.customers[0] : conversation.customers;
    return respond(200, {
      ok: true,
      conversation: {
        id: conversation.id, customerId: conversation.customer_id, status: conversation.status,
        customerName: customer && typeof customer === "object" ? (customer as Record<string, unknown>).name : null,
        customerPhone: customer && typeof customer === "object" ? (customer as Record<string, unknown>).phone : null,
      },
      messages: messages || [],
    });
  }

  return respond(404, { ok: false, error: "UNKNOWN_ACTION" });
});
