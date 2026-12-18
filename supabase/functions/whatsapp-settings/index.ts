import { createClient } from "npm:@supabase/supabase-js@2";
import { readBoundedRequestBody } from "../_shared/http/requestBodyLimit.ts";

type Json = Record<string, unknown>;
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};
const respond = (status: number, body: Json) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });
const normalize = (value: unknown, max = 4096) =>
  typeof value === "string" && value.length <= max ? value.trim() : "";
const isSuperAdmin = (value: unknown) =>
  String(value || "").trim().toUpperCase().replace(/\s+/g, "_") === "SUPER_ADMIN";

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return respond(405, { ok: false, error: "METHOD_NOT_ALLOWED" });

  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("auth_supabase_secret_key") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY") || "";
  if (!url || !serviceKey || !anonKey) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });

  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() || "";
  if (!bearer || bearer === anonKey) return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });

  const bytes = await readBoundedRequestBody(request, 12 * 1024).catch(() => null);
  if (!bytes) return respond(413, { ok: false, error: "INVALID_OR_OVERSIZED_REQUEST" });
  let body: Json;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid");
    body = parsed as Json;
  } catch {
    return respond(400, { ok: false, error: "INVALID_REQUEST" });
  }

  const caller = createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${bearer}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await caller.auth.getUser(bearer);
  if (authError || !authData.user) return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });

  const { data: profile, error: profileError } = await caller.rpc("get_current_admin_profile");
  if (profileError || !profile || profile.authenticated !== true ||
      profile.is_admin !== true || profile.is_active !== true ||
      profile.auth_user_id !== authData.user.id) {
    return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });
  }
  const permissions = Array.isArray(profile.permissions) ? profile.permissions : [];
  if (!isSuperAdmin(profile.role) && !permissions.includes("settings:manage")) {
    return respond(403, { ok: false, error: "WHATSAPP_SETTINGS_PERMISSION_REQUIRED" });
  }

  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const action = normalize(body.action, 16);

  if (action === "save_webhook_token") {
    const token = normalize(body.webhookVerifyToken, 256);
    if (token.length < 8) return respond(400, { ok: false, error: "INVALID_WHATSAPP_CONFIGURATION" });
    const { error } = await admin.rpc("whatsapp_recovery_save_webhook_verify_token", {
      p_token: token,
      p_actor_auth_user_id: authData.user.id,
    });
    if (error) return respond(503, { ok: false, error: "WHATSAPP_CONFIGURATION_SAVE_FAILED" });
    return respond(200, { ok: true, saved: true });
  }

  if (action === "read") {
    const { data, error } = await admin.rpc("whatsapp_recovery_get_status");
    if (error) return respond(503, { ok: false, error: "WHATSAPP_CONFIGURATION_UNAVAILABLE" });
    const status = data && typeof data === "object" ? data as Json : { configured: false };
    return respond(200, {
      ok: true,
      config: {
        configured: status.configured === true,
        updatedAt: typeof status.updated_at === "string" ? status.updated_at : null,
        phoneNumberId: typeof status.phone_number_id === "string" ? status.phone_number_id : "",
        graphApiVersion: typeof status.graph_api_version === "string" ? status.graph_api_version : "v27.0",
        templateName: typeof status.template_name === "string" ? status.template_name : "",
        templateLanguage: typeof status.template_language === "string" ? status.template_language : "ar",
        hasAccessToken: status.has_access_token === true,
        hasWebhookVerifyToken: status.has_webhook_verify_token === true,
        hasAppSecret: status.has_app_secret === true,
      },
    });
  }

  if (action !== "save") return respond(404, { ok: false, error: "UNKNOWN_ACTION" });

  const { data: previous, error: previousError } = await admin.rpc("whatsapp_recovery_get_config");
  if (previousError) return respond(503, { ok: false, error: "WHATSAPP_CONFIGURATION_UNAVAILABLE" });
  const old = previous && typeof previous === "object" ? previous as Json : {};
  const accessToken = normalize(body.accessToken, 4096) || normalize(old.accessToken, 4096);
  const phoneNumberId = normalize(body.phoneNumberId, 64) || normalize(old.phoneNumberId, 64);
  const graphApiVersion = normalize(body.graphApiVersion, 16) || normalize(old.graphApiVersion, 16) || "v27.0";
  const templateName = normalize(body.templateName, 128) || normalize(old.templateName, 128);
  const templateLanguage = normalize(body.templateLanguage, 16) || normalize(old.templateLanguage, 16) || "ar";
  const webhookVerifyToken = normalize(body.webhookVerifyToken, 256) || normalize(old.webhookVerifyToken, 256);
  const appSecret = normalize(body.appSecret, 512) || normalize(old.appSecret, 512);

  if (accessToken.length < 20 || !/^\d{8,32}$/.test(phoneNumberId) ||
      !/^v\d+\.\d+$/.test(graphApiVersion) ||
      !/^[a-z0-9_]{1,128}$/.test(templateName) ||
      !/^[a-z]{2}(?:_[A-Z]{2})?$/.test(templateLanguage) ||
      webhookVerifyToken.length < 8 || appSecret.length < 32) {
    return respond(400, { ok: false, error: "INVALID_WHATSAPP_CONFIGURATION" });
  }

  const { error: saveError } = await admin.rpc("whatsapp_recovery_save_config", {
    p_config: {
      accessToken, phoneNumberId, graphApiVersion, templateName, templateLanguage,
      webhookVerifyToken, appSecret,
    },
    p_actor_auth_user_id: authData.user.id,
  });
  if (saveError) return respond(503, { ok: false, error: "WHATSAPP_CONFIGURATION_SAVE_FAILED" });
  return respond(200, { ok: true, saved: true });
});
