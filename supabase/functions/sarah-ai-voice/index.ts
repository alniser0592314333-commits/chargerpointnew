import { createClient } from "npm:@supabase/supabase-js@2";
import { readBoundedRequestBody } from "../_shared/http/requestBodyLimit.ts";

const MAX_BODY_BYTES = 12 * 1024;
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const BUCKET = "sarah-voice-messages";
const ALLOWED_MIME_TYPES = new Set([
  "audio/webm", "audio/mp4", "audio/ogg", "audio/wav",
  "audio/mpeg", "audio/aac", "audio/3gpp",
]);
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};
const respond = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers });
const safeText = (value: unknown, max: number) =>
  typeof value === "string" && value.length <= max ? value.trim() : "";

const base64 = (bytes: Uint8Array) => {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
  }
  return btoa(binary);
};

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers });
  if (request.method !== "POST") return respond(405, { ok: false, error: "METHOD_NOT_ALLOWED" });

  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("auth_supabase_secret_key")
    || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")
    || Deno.env.get("SUPABASE_PUBLISHABLE_KEY") || "";
  if (!url || !serviceKey || !anonKey) return respond(503, { ok: false, error: "SERVICE_UNAVAILABLE" });

  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() || "";
  if (!bearer || bearer === anonKey) return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });

  const declared = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return respond(413, { ok: false, error: "REQUEST_TOO_LARGE" });
  let raw: Uint8Array | null;
  try { raw = await readBoundedRequestBody(request, MAX_BODY_BYTES); }
  catch { return respond(400, { ok: false, error: "INVALID_REQUEST_BODY" }); }
  if (!raw) return respond(413, { ok: false, error: "REQUEST_TOO_LARGE" });

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(raw));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid");
    body = parsed as Record<string, unknown>;
  } catch { return respond(400, { ok: false, error: "INVALID_REQUEST" }); }

  const caller = createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${bearer}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await caller.auth.getUser(bearer);
  if (authError || !authData.user) return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });

  const jwtPart = bearer.split(".")[1] || "";
  let sessionId = "";
  try {
    const normalized = jwtPart.replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="))) as Record<string, unknown>;
    sessionId = typeof claims.session_id === "string" ? claims.session_id : "";
  } catch { sessionId = ""; }
  if (!sessionId) return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });

  const { data: profile, error: profileError } = await caller.rpc("sarah_ai_get_chat_access_context", {
    p_cached_permissions_version: null,
  });
  if (profileError || !profile || profile.authenticated !== true || profile.is_admin !== true
    || profile.is_active !== true || profile.auth_user_id !== authData.user.id) {
    return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });
  }
  const role = String(profile.role || "").toUpperCase().replace(/\s+/g, "_");
  const permissions = Array.isArray(profile.permissions)
    ? profile.permissions.filter((item: unknown): item is string => typeof item === "string")
    : [];
  if (role !== "SUPER_ADMIN" && !permissions.includes("ai:use")) {
    return respond(403, { ok: false, error: "AI_USE_PERMISSION_REQUIRED" });
  }

  const admin = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const action = safeText(body.action, 32);

  if (action === "transcribe") {
    const path = safeText(body.path, 500);
    const mimeType = safeText(body.mimeType, 80).toLowerCase();
    const actor = authData.user.id;
    const pathPattern = new RegExp(
      `^${actor}/\\d{4}-\\d{2}-\\d{2}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(?:webm|m4a|ogg|wav|mp3|aac|3gp)$`,
      "i",
    );
    if (!pathPattern.test(path) || !ALLOWED_MIME_TYPES.has(mimeType)) {
      return respond(400, { ok: false, error: "AUDIO_PATH_OR_TYPE_INVALID" });
    }

    const { data: runtimeConfig, error: runtimeError } = await admin.rpc("sarah_ai_get_runtime_config");
    const { data: providerSecret, error: secretError } = await admin.rpc("sarah_ai_get_provider_secret");
    if (runtimeError || !runtimeConfig || runtimeConfig.enabled !== true || runtimeConfig.provider_id !== "gemini") {
      return respond(503, { ok: false, error: "AI_PROVIDER_NOT_CONFIGURED" });
    }
    if (secretError || typeof providerSecret !== "string" || !providerSecret) {
      return respond(503, { ok: false, error: "PROVIDER_CREDENTIAL_UNAVAILABLE" });
    }

    const { data: audio, error: downloadError } = await admin.storage.from(BUCKET).download(path);
    if (downloadError || !audio) return respond(404, { ok: false, error: "AUDIO_FILE_NOT_FOUND" });
    if (audio.size < 1 || audio.size > MAX_AUDIO_BYTES) return respond(413, { ok: false, error: "AUDIO_SIZE_LIMIT" });
    const actualMime = (audio.type || mimeType).split(";")[0].toLowerCase();
    if (!ALLOWED_MIME_TYPES.has(actualMime) || actualMime !== mimeType) {
      return respond(400, { ok: false, error: "AUDIO_MIME_MISMATCH" });
    }

    let encoded: string;
    try { encoded = base64(new Uint8Array(await audio.arrayBuffer())); }
    catch { return respond(400, { ok: false, error: "AUDIO_READ_FAILED" }); }

    const transcriptionPrompt = [
      "حوّل التسجيل الصوتي التالي إلى نص مكتوب حرفياً باللغة التي تحدث بها المتكلم.",
      "المتحدث يتحدث غالباً باللهجة الفلسطينية العامية؛ حافظ على اللهجة ولا تحوّلها إلى فصحى.",
      "انتبه لأسماء الأشخاص والعملاء والمنتجات والأجهزة والأرقام والمبالغ المالية، واكتبها كما سمعتها دون اختراع أو تصحيح تخميني.",
      "لا تلخّص ولا تشرح ولا تضف عناوين أو علامات اقتباس. أخرج النص المنطوق فقط.",
      "إذا لم يكن هناك كلام مفهوم، أخرج سلسلة فارغة.",
    ].join(" ");

    let providerResponse: Response;
    try {
      providerResponse = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": providerSecret },
        body: JSON.stringify({
          contents: [{
            role: "user",
            parts: [
              { text: transcriptionPrompt },
              { inlineData: { mimeType: actualMime, data: encoded } },
            ],
          }],
          generationConfig: { temperature: 0, maxOutputTokens: 2048 },
        }),
        signal: AbortSignal.timeout(45000),
      });
    } catch (error) {
      console.error("Sarah audio transcription transport failed", {
        actor,
        errorName: error instanceof Error ? error.name : "UNKNOWN",
      });
      return respond(503, { ok: false, error: "AUDIO_TRANSCRIPTION_UNAVAILABLE" });
    }

    if (!providerResponse.ok) {
      const status = providerResponse.status;
      await providerResponse.body?.cancel().catch(() => undefined);
      return respond(status === 429 ? 429 : status >= 500 ? 503 : 422, {
        ok: false,
        error: status === 429 ? "GEMINI_QUOTA_OR_RATE_LIMIT" : "AUDIO_TRANSCRIPTION_FAILED",
      });
    }

    const providerData = await providerResponse.json().catch(() => null) as Record<string, unknown> | null;
    const candidates = Array.isArray(providerData?.candidates) ? providerData.candidates : [];
    const first = candidates[0] && typeof candidates[0] === "object"
      ? candidates[0] as Record<string, unknown> : {};
    const candidateContent = first.content && typeof first.content === "object"
      ? first.content as Record<string, unknown> : {};
    const parts = Array.isArray(candidateContent.parts) ? candidateContent.parts : [];
    const transcript = parts.map((part) =>
      part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string"
        ? (part as Record<string, unknown>).text as string : ""
    ).join("").trim().slice(0, 6000);
    if (!transcript) return respond(422, { ok: false, error: "AUDIO_TRANSCRIPTION_EMPTY" });
    return respond(200, { ok: true, transcript });
  }

  if (action === "speak") {
    const text = safeText(body.text, 2400);
    if (!text) return respond(400, { ok: false, error: "SPEECH_TEXT_REQUIRED" });
    const { data: runtimeConfig, error: runtimeError } = await admin.rpc("sarah_ai_get_runtime_config");
    const { data: providerSecret, error: secretError } = await admin.rpc("sarah_ai_get_provider_secret");
    if (runtimeError || !runtimeConfig || runtimeConfig.enabled !== true || runtimeConfig.provider_id !== "gemini") {
      return respond(503, { ok: false, error: "AI_PROVIDER_NOT_CONFIGURED" });
    }
    if (secretError || typeof providerSecret !== "string" || !providerSecret) {
      return respond(503, { ok: false, error: "PROVIDER_CREDENTIAL_UNAVAILABLE" });
    }
    let speechResponse: Response;
    try {
      speechResponse = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-lite-tts:generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": providerSecret },
        body: JSON.stringify({
          contents: [{
            role: "user",
            parts: [{
              text: [
                "أنتِ سارة، مساعدة افتراضية بصوت امرأة فلسطينية.",
                "اقرئي النص التالي كما هو دون حذف أو تلخيص أو تغيير المعنى.",
                "استخدمي لهجة فلسطينية محكية طبيعية قريبة من اللهجة الغزّية والفلسطينية اليومية، وليست المصرية أو الخليجية أو الفصحى المتكلّفة.",
                "استخدمي إيقاعاً فلسطينياً دافئاً وواضحاً وودوداً، مع نطق فلسطيني طبيعي للقاف حسب الكلمة والسياق.",
                "الصوت أنثوي بوضوح، ناعم ودافئ وناضج، وليس صوت رجل أو صوتاً طفولياً مبالغاً فيه.",
                "حافظي على الأسماء المحلية وأسماء الأجهزة والأرقام والمبالغ كما كُتبت، ولا تغيّري أي معلومة.",
                "النص المطلوب قراءته:",
                text,
              ].join("\\n"),
            }],
          }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { languageCode: "ar", voiceConfig: { prebuiltVoiceConfig: { voiceName: "Sulafat" } } },
          },
        }),
        signal: AbortSignal.timeout(45000),
      });
    } catch {
      return respond(503, { ok: false, error: "SPEECH_GENERATION_UNAVAILABLE" });
    }
    if (!speechResponse.ok) {
      const status = speechResponse.status;
      await speechResponse.body?.cancel().catch(() => undefined);
      return respond(status === 429 ? 429 : 503, {
        ok: false,
        error: status === 429 ? "GEMINI_QUOTA_OR_RATE_LIMIT" : "SPEECH_GENERATION_FAILED",
      });
    }
    const speechData = await speechResponse.json().catch(() => null) as Record<string, unknown> | null;
    const candidates = Array.isArray(speechData?.candidates) ? speechData.candidates : [];
    const candidate = candidates[0] && typeof candidates[0] === "object"
      ? candidates[0] as Record<string, unknown> : {};
    const content = candidate.content && typeof candidate.content === "object"
      ? candidate.content as Record<string, unknown> : {};
    const parts = Array.isArray(content.parts) ? content.parts : [];
    const audioPart = parts.find((part) => {
      if (!part || typeof part !== "object") return false;
      const inlineData = (part as Record<string, unknown>).inlineData;
      return inlineData && typeof inlineData === "object"
        && typeof (inlineData as Record<string, unknown>).data === "string";
    }) as Record<string, unknown> | undefined;
    const inlineData = audioPart?.inlineData as Record<string, unknown> | undefined;
    if (!inlineData || typeof inlineData.data !== "string") {
      return respond(502, { ok: false, error: "SPEECH_AUDIO_EMPTY" });
    }
    const audioBase64 = inlineData.data;
    if (audioBase64.length > 8 * 1024 * 1024) return respond(413, { ok: false, error: "SPEECH_AUDIO_TOO_LARGE" });
    return respond(200, {
      ok: true,
      audioBase64,
      mimeType: safeText(inlineData.mimeType, 80) || "audio/pcm;rate=24000",
    });
  }

  if (action === "live_token") {
    const { data: runtimeConfig, error: runtimeError } = await admin.rpc("sarah_ai_get_runtime_config");
    const { data: providerSecret, error: secretError } = await admin.rpc("sarah_ai_get_provider_secret");
    if (runtimeError || !runtimeConfig || runtimeConfig.enabled !== true || runtimeConfig.provider_id !== "gemini") {
      return respond(503, { ok: false, error: "AI_PROVIDER_NOT_CONFIGURED" });
    }
    if (secretError || typeof providerSecret !== "string" || !providerSecret) {
      return respond(503, { ok: false, error: "PROVIDER_CREDENTIAL_UNAVAILABLE" });
    }

    const now = Date.now();
    const expiresAt = new Date(now + 15 * 60 * 1000).toISOString();
    const newSessionExpireTime = new Date(now + 60 * 1000).toISOString();
    const liveConfig = {
      responseModalities: ["TEXT"],
      inputAudioTranscription: {
        languageCodes: [],
        customVocabulary: [
          "نقطة الشحن", "سارة", "آيفون", "سامسونج", "شاومي", "ريدمي",
          "أوبو", "هواوي", "شاحن", "بطارية", "رصيد", "دفعة",
          "طلب", "تم التسليم", "قيد الشحن", "BIN",
        ],
      },
    };
    let tokenResponse: Response;
    try {
      tokenResponse = await fetch("https://generativelanguage.googleapis.com/v1beta/auth_tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": providerSecret },
        body: JSON.stringify({
          uses: 1,
          expireTime: expiresAt,
          newSessionExpireTime,
          liveConnectConstraints: {
            model: "models/gemini-3.5-transcribe-live",
            config: liveConfig,
          },
        }),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      return respond(503, { ok: false, error: "LIVE_TOKEN_UNAVAILABLE" });
    }
    const tokenData = await tokenResponse.json().catch(() => null) as Record<string, unknown> | null;
    if (!tokenResponse.ok || typeof tokenData?.name !== "string") {
      return respond(tokenResponse.status === 429 ? 429 : 503, {
        ok: false,
        error: tokenResponse.status === 429 ? "GEMINI_QUOTA_OR_RATE_LIMIT" : "LIVE_TOKEN_UNAVAILABLE",
      });
    }
    return respond(200, {
      ok: true,
      token: tokenData.name,
      model: "gemini-3.5-transcribe-live",
      expiresAt: typeof tokenData.expireTime === "string" ? tokenData.expireTime : expiresAt,
    });
  }

  return respond(400, { ok: false, error: "VOICE_ACTION_INVALID" });
});
