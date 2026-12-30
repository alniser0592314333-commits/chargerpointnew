import { createClient } from "npm:@supabase/supabase-js@2";
import { readBoundedRequestBody } from "../_shared/http/requestBodyLimit.ts";

type Json = Record<string, unknown>;
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store, private",
};
const respond = (status: number, body: Json) => new Response(JSON.stringify(body), { status, headers });
const MODEL = "gemini-live-1";
const SYSTEM_INSTRUCTION = `أنت سارة لايف، مساعدة صوتية فلسطينية واضحة وطبيعية. تحدثي بالعربية الفلسطينية القريبة من لهجة غزة، بإجابات قصيرة ومباشرة. هذه جلسة صوت وصورة مباشرة: استمعي إلى المستخدم أثناء كلامه، وأجيبي بصوتك ونصك دون طلب تسجيل منفصل. لا تدّعي رؤية الشاشة إذا لم تستدعي أداة الملاحظة. عندما يطلب المستخدم تفاعلاً مع الهاتف، استدعي أداة Sarah Live المناسبة ولا تخترعي نتيجة. لا تطلبي أو تكرري كلمات المرور أو PIN أو BIN أو OTP، ولا ترسلي قيماً سرية إلى أدوات التحكم أو إلى نفسك. لا تنفذي حذفاً أو دفعاً أو تحويلاً مالياً أو إرسال رسائل أو موافقات نهائية؛ اطلبي تأكيداً صريحاً منفصلاً من المستخدم عبر واجهة التطبيق. لا تعلني نجاح أي فعل إلا بعد نتيجة تحقق صريحة. لا تستخدمي أدوات عقل سارة الإداري الحالي؛ هذه قناة تحكم مرئي مستقلة.`;

const tools = [
  {
    type: "function",
    name: "sarah_live_observe_screen",
    description: "اقرئي عناصر الشاشة الحالية عبر خدمة الوصول المحلية، مع حجب حقول كلمات المرور. استخدميها قبل اختيار عنصر أو بعد أي تغيير.",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    type: "function",
    name: "sarah_live_ui_action",
    description: "نفّذي فعلاً واحداً فقط على واجهة المستخدم الحالية. يجب ذكر النص المتوقع ظهوره بعد الفعل للتحقق. لا تستخدمي لإدخال كلمات مرور أو OTP أو BIN أو PIN أو تنفيذ عمليات مالية حساسة.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["tap_text", "type_text", "scroll_forward", "scroll_backward", "back", "home", "recents"], description: "نوع التفاعل المطلوب." },
        target_text: { type: "string", description: "النص الظاهر الفريد للعنصر عند النقر." },
        text: { type: "string", description: "نص عادي غير سري فقط لإدخاله في حقل غير حساس." },
        expected_visible_text: { type: "string", description: "نص واضح متوقع ظهوره بعد تنفيذ الفعل للتحقق من النتيجة." },
      },
      required: ["action", "expected_visible_text"],
    },
  },
];

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers });
  if (request.method !== "POST") return respond(405, { ok: false, error: "METHOD_NOT_ALLOWED" });
  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("auth_supabase_secret_key") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY") || "";
  if (!url || !serviceKey || !anonKey) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\\s+/i, "").trim() || "";
  if (!bearer || bearer === anonKey) return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });
  let raw: Uint8Array | null;
  try { raw = await readBoundedRequestBody(request, 4096); } catch { return respond(400, { ok: false, error: "INVALID_REQUEST_BODY" }); }
  if (!raw) return respond(413, { ok: false, error: "REQUEST_TOO_LARGE" });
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
  const role = String(profile.role || "").trim().toUpperCase().replace(/\\s+/g, "_");
  if (role !== "SUPER_ADMIN" && !permissions.includes("ai:use")) return respond(403, { ok: false, error: "AI_USE_PERMISSION_REQUIRED" });

  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: config, error: configError } = await admin.rpc("sarah_live_get_provider_secret");
  if (configError || !config || config.enabled !== true || typeof config.api_key !== "string" || !config.api_key) {
    return respond(409, { ok: false, error: "SARAH_LIVE_PROVIDER_NOT_ENABLED" });
  }

  let interactionResponse: Response;
  try {
    interactionResponse = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": config.api_key },
      body: JSON.stringify({
        model: MODEL,
        store: false,
        system_instruction: SYSTEM_INSTRUCTION,
        tools,
        generation_config: {
          thinking_level: "minimal",
          speech_config: [{ voice: "Fola", language: "ar" }],
        },
        api_version: "v1beta",
      }),
      signal: AbortSignal.timeout(15000),
      cache: "no-store",
    });
  } catch {
    return respond(503, { ok: false, error: "SARAH_LIVE_SESSION_CREATE_FAILED" });
  }
  const interaction = await interactionResponse.json().catch(() => null) as Json | null;
  const interactionId = typeof interaction?.id === "string" ? interaction.id : "";
  if (!interactionResponse.ok || !interactionId) {
    const providerError = interaction?.error && typeof interaction.error === "object" ? interaction.error as Json : {};
    console.error("Sarah Live interaction creation failed", {
      status: interactionResponse.status,
      code: typeof providerError.code === "string" ? providerError.code : "UNKNOWN",
    });
    return respond(interactionResponse.status === 429 ? 429 : 503, {
      ok: false,
      error: interactionResponse.status === 429 ? "SARAH_LIVE_RATE_LIMITED" : "SARAH_LIVE_SESSION_CREATE_FAILED",
    });
  }

  let tokenResponse: Response;
  try {
    tokenResponse = await fetch(`https://generativelanguage.googleapis.com/v1beta/interactions/${encodeURIComponent(interactionId)}/auth_tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": config.api_key },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(10000),
      cache: "no-store",
    });
  } catch {
    return respond(503, { ok: false, error: "SARAH_LIVE_TOKEN_CREATE_FAILED" });
  }
  const token = await tokenResponse.json().catch(() => null) as Json | null;
  const authToken = typeof token?.auth_token === "string" ? token.auth_token : "";
  if (!tokenResponse.ok || !authToken) {
    console.error("Sarah Live ephemeral token creation failed", { status: tokenResponse.status });
    return respond(503, { ok: false, error: "SARAH_LIVE_TOKEN_CREATE_FAILED" });
  }
  return respond(200, {
    ok: true,
    interactionId,
    authToken,
    model: MODEL,
    expiresAt: typeof token?.expires_at === "string" ? token.expires_at : null,
  });
});
