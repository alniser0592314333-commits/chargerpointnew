import { createClient } from "npm:@supabase/supabase-js@2";
import { readBoundedRequestBody } from "../_shared/http/requestBodyLimit.ts";

type Json = Record<string, unknown>;
const MAX_BODY_BYTES = 8 * 1024;
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store, private",
};
const respond = (status: number, body: Json) => new Response(JSON.stringify(body), { status, headers });
const normalize = (value: unknown, max = 256) => typeof value === "string" && value.length <= max ? value.trim() : "";

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers });
  if (request.method !== "POST") return respond(405, { ok: false, error: "METHOD_NOT_ALLOWED" });

  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("auth_supabase_secret_key") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY") || "";
  if (!url || !serviceKey || !anonKey) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });

  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() || "";
  if (!bearer || bearer === anonKey) return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });
  const declared = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return respond(413, { ok: false, error: "REQUEST_TOO_LARGE" });
  let bytes: Uint8Array | null;
  try { bytes = await readBoundedRequestBody(request, MAX_BODY_BYTES); } catch { return respond(400, { ok: false, error: "INVALID_REQUEST_BODY" }); }
  if (!bytes) return respond(413, { ok: false, error: "REQUEST_TOO_LARGE" });
  let body: Json;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid");
    body = parsed as Json;
  } catch { return respond(400, { ok: false, error: "INVALID_REQUEST" }); }

  const caller = createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${bearer}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await caller.auth.getUser(bearer);
  if (authError || !authData.user) return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });
  const { data: profile, error: profileError } = await caller.rpc("get_current_admin_profile");
  if (profileError || !profile || profile.authenticated !== true || profile.is_admin !== true
    || profile.is_active !== true || profile.auth_user_id !== authData.user.id) {
    return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });
  }
  const permissions = Array.isArray(profile.permissions) ? profile.permissions : [];
  const role = String(profile.role || "").trim().toUpperCase().replace(/\s+/g, "_");
  if (role !== "SUPER_ADMIN" && !permissions.includes("ai:manage")) {
    return respond(403, { ok: false, error: "AI_MANAGE_PERMISSION_REQUIRED" });
  }

  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const action = normalize(body.action, 24);

  if (action === "read") {
    const { data, error } = await caller.rpc("sarah_live_read_provider_config");
    if (error) return respond(503, { ok: false, error: "SARAH_LIVE_CONFIG_UNAVAILABLE" });
    return respond(200, { ok: true, config: data || null });
  }

  if (action === "save") {
    const apiKey = normalize(body.apiKey, 512);
    const modelId = normalize(body.modelId, 64) || "gemini-live-1";
    if (modelId !== "gemini-live-1") return respond(400, { ok: false, error: "SARAH_LIVE_MODEL_UNSUPPORTED" });
    if (body.apiKey !== undefined && apiKey.length < 20) return respond(400, { ok: false, error: "INVALID_API_KEY_FORMAT" });
    const { error } = await caller.rpc("sarah_live_save_provider_config", {
      p_api_key: body.apiKey === undefined ? null : apiKey,
      p_model_id: modelId,
    });
    if (error) return respond(400, { ok: false, error: error.message?.includes("API key is required") ? "API_KEY_REQUIRED" : "SARAH_LIVE_CONFIG_SAVE_FAILED" });
    return respond(200, { ok: true, saved: true, enabled: false });
  }

  if (action === "test") {
    const { data: credential, error } = await admin.rpc("sarah_live_get_provider_secret");
    if (error || !credential || credential.enabled === undefined || typeof credential.api_key !== "string" || !credential.api_key) {
      return respond(400, { ok: false, error: "SARAH_LIVE_API_NOT_CONFIGURED" });
    }
    let response: Response;
    try {
      response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-live-1", {
        method: "GET",
        headers: { "x-goog-api-key": credential.api_key },
        signal: AbortSignal.timeout(12000),
        cache: "no-store",
      });
    } catch {
      await caller.rpc("sarah_live_set_provider_state", { p_enabled: false, p_test_status: "failed" });
      return respond(503, { ok: false, error: "SARAH_LIVE_PROVIDER_UNAVAILABLE" });
    }
    if (!response.ok) {
      await caller.rpc("sarah_live_set_provider_state", { p_enabled: false, p_test_status: "failed" });
      return respond(response.status === 401 || response.status === 403 ? 400 : response.status === 429 ? 429 : 503, {
        ok: false,
        error: response.status === 401 || response.status === 403 ? "SARAH_LIVE_API_KEY_REJECTED"
          : response.status === 404 ? "SARAH_LIVE_MODEL_UNAVAILABLE"
          : response.status === 429 ? "SARAH_LIVE_RATE_LIMITED" : "SARAH_LIVE_PROVIDER_UNAVAILABLE",
      });
    }
    await caller.rpc("sarah_live_set_provider_state", { p_enabled: false, p_test_status: "connected" });
    return respond(200, { ok: true, connected: true, providerId: "gemini_live", modelId: "gemini-live-1" });
  }

  if (action === "enable") {
    const enabled = body.enabled === true;
    const { error } = await caller.rpc("sarah_live_set_provider_state", { p_enabled: enabled, p_test_status: null });
    if (error) return respond(400, { ok: false, error: "SARAH_LIVE_TEST_REQUIRED" });
    return respond(200, { ok: true, enabled });
  }

  if (action === "delete") {
    const { data, error } = await caller.rpc("sarah_live_delete_provider_config");
    if (error || data !== true) return respond(503, { ok: false, error: "SARAH_LIVE_CONFIG_DELETE_FAILED" });
    return respond(200, { ok: true, deleted: true });
  }

  return respond(400, { ok: false, error: "UNKNOWN_ACTION" });
});
