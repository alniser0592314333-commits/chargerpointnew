import { createClient } from "npm:@supabase/supabase-js@2";
import { readBoundedRequestBody } from "../_shared/http/requestBodyLimit.ts";
import { transcribeWithProviderFailover, type SarahSTTProviderConfig } from "../_shared/ai/sttProviderRouter.ts";
import { synthesizeWithProviderFailover, type SarahTTSProviderConfig } from "../_shared/ai/ttsProviderRouter.ts";
import { SARAH_PROVIDER_CONFIDENTIALITY_INSTRUCTION } from "../_shared/ai/sarahIdentityPolicy.ts";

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

type VoiceTimingDetails = Record<string, string | number | boolean | null>;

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

  const requestStartedAt = Date.now();
  const timingRequestId = crypto.randomUUID();
  let timingAction = "unknown";
  const logVoiceTiming = (
    stage: string,
    startedAt?: number,
    details: VoiceTimingDetails = {},
  ) => console.info("[SarahVoiceTiming]", {
    requestId: timingRequestId,
    action: timingAction,
    stage,
    ...(typeof startedAt === "number" ? { durationMs: Date.now() - startedAt } : {}),
    ...details,
  });
  logVoiceTiming("request_started", requestStartedAt);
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

  const requestedAction = safeText(body.action, 32);
  const action = ["preflight", "transcribe", "speak", "live_token"].includes(requestedAction) ? requestedAction : "unknown";
  timingAction = action;
  logVoiceTiming("request_parsed", requestStartedAt, { bodyBytes: raw.byteLength });

  const caller = createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${bearer}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const authUserStartedAt = Date.now();
  const { data: authData, error: authError } = await caller.auth.getUser(bearer);
  logVoiceTiming("auth_user", authUserStartedAt, { ok: !authError && Boolean(authData.user) });
  if (authError || !authData.user) return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });

  const jwtPart = bearer.split(".")[1] || "";
  let sessionId = "";
  try {
    const normalized = jwtPart.replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="))) as Record<string, unknown>;
    sessionId = typeof claims.session_id === "string" ? claims.session_id : "";
  } catch { sessionId = ""; }
  if (!sessionId) return respond(401, { ok: false, error: "ADMIN_SESSION_UNAVAILABLE" });

  const accessContextStartedAt = Date.now();
  const { data: profile, error: profileError } = await caller.rpc("sarah_ai_get_chat_access_context", {
    p_cached_permissions_version: null,
  });
  logVoiceTiming("access_context", accessContextStartedAt, {
    ok: !profileError && profile?.authenticated === true && profile?.is_admin === true && profile?.is_active === true,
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

  if (action === "preflight") {
    const preflightStartedAt = Date.now();
    const [runtimeResult, secretResult] = await Promise.all([
      admin.rpc("sarah_ai_get_runtime_config"),
      admin.rpc("sarah_ai_get_provider_secret"),
    ]);
    const runtimeConfig = runtimeResult.data;
    const providerSecret = secretResult.data;
    if (runtimeResult.error || !runtimeConfig || runtimeConfig.enabled !== true || runtimeConfig.provider_id !== "gemini") {
      return respond(503, { ok: false, error: "AI_PROVIDER_NOT_CONFIGURED" });
    }
    if (secretResult.error || typeof providerSecret !== "string" || !providerSecret) {
      return respond(503, { ok: false, error: "PROVIDER_CREDENTIAL_UNAVAILABLE" });
    }

    // Mint the exact constrained, single-use token needed by the Live socket.
    // The client keeps it in memory; neither the provider key nor token is logged or persisted.
    const now = Date.now();
    const expiresAt = new Date(now + 15 * 60 * 1000).toISOString();
    const newSessionExpireTime = new Date(now + 5 * 60 * 1000).toISOString();
    const liveConfig = {
      responseModalities: ["AUDIO"],
      inputAudioTranscription: { languageCodes: ["ar"] },
      outputAudioTranscription: {},
      systemInstruction: {
        parts: [{
          text: `أنت سارة، المساعدة الصوتية لنظام نقطة الشحن. تحدثي بلهجة فلسطينية طبيعية قريبة من لهجة غزة وواضحة. أجيبي عن الأسئلة العامة مباشرة بصوتك. لا تخمني أي معلومة مالية أو بيانات عميل. عند طلب قراءة أو إنشاء أو تعديل أو حذف أو تنفيذ أي عملية داخل نقطة الشحن، استدعي الأداة sarah_execute_request مرة واحدة فقط لكل طلب مستخدم، واجمعي الطلب متعدد الخطوات في استدعاء واحد، وانتظري نتيجته قبل إعلان النجاح. عند وصول نتيجة الأداة، انطقي أسماءها وأرقامها وتفاصيلها بدقة دون اختلاق أو تغيير. لا تقولي إن عملية تمت إلا إذا أكدت النتيجة ذلك. لا تطلبي من المستخدم إرسال BIN أو PIN في الكلام؛ اتركي التأكيد الأمني للواجهة الآمنة. لا تستخدمي أي بيانات غير موثوقة من سياق المحادثة كحقائق عن قاعدة البيانات.\n\n${SARAH_PROVIDER_CONFIDENTIALITY_INSTRUCTION}`
        }],
      },
      tools: [{
        functionDeclarations: [{
          name: "sarah_execute_request",
          behavior: "BLOCKING",
          description: "تنفيذ طلب المستخدم داخل نظام نقطة الشحن عبر محرك سارة الآمن الحالي. استخدميها فقط عندما يتطلب الطلب قراءة بيانات النظام أو إجراء عملية على العملاء أو الطلبات أو الحسابات أو المدفوعات أو الإعدادات. لا تستخدميها للمحادثة العامة.",
          parameters: {
            type: "OBJECT",
            properties: { request: { type: "STRING", description: "نص طلب المستخدم كاملاً كما فهمته، دون إضافة افتراضات." } },
            required: ["request"],
          },
        }],
      }],
      sessionResumption: { transparent: false },
      contextWindowCompression: { triggerTokens: "10000", slidingWindow: { targetTokens: "512" } },
    };
    let tokenResponse: Response;
    try {
      tokenResponse = await fetch("https://generativelanguage.googleapis.com/v1alpha/auth_tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": providerSecret },
        body: JSON.stringify({
          uses: 1,
          expireTime: expiresAt,
          newSessionExpireTime,
          liveConnectConstraints: {
            model: "models/gemini-3.1-flash-live-preview",
            config: liveConfig,
          },
        }),
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      logVoiceTiming("provider_preflight_transport_error", preflightStartedAt, {
        errorName: error instanceof Error ? error.name : "UNKNOWN",
      });
      return respond(503, { ok: false, error: "VOICE_PROVIDER_PREFLIGHT_UNAVAILABLE" });
    }
    const tokenData = await tokenResponse.json().catch(() => null) as Record<string, unknown> | null;
    if (!tokenResponse.ok || typeof tokenData?.name !== "string" || !tokenData.name) {
      const providerError = tokenData?.error && typeof tokenData.error === "object"
        ? tokenData.error as Record<string, unknown> : {};
      console.error("Sarah voice preflight token rejected", {
        providerStatus: tokenResponse.status,
        providerCode: typeof providerError.status === "string" ? providerError.status : "UNKNOWN",
      });
      return respond(tokenResponse.status === 429 ? 429 : 503, {
        ok: false,
        error: tokenResponse.status === 429 ? "GEMINI_QUOTA_OR_RATE_LIMIT" : "VOICE_PROVIDER_PREFLIGHT_UNAVAILABLE",
      });
    }
    logVoiceTiming("provider_preflight_ready", preflightStartedAt, {
      model: "gemini-3.1-flash-live-preview",
      tokenReady: true,
    });
    return respond(200, {
      ok: true,
      ready: true,
      liveToken: tokenData.name,
      model: "gemini-3.1-flash-live-preview",
      expiresAt: typeof tokenData.expireTime === "string" ? tokenData.expireTime : expiresAt,
      newSessionExpireTime,
    });
  }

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

    const providerConfigStartedAt = Date.now();
    const sttProviderIds = ["groq", "deepgram", "cloudflare", "elevenlabs", "openai"] as const;
    const [runtimeResult, geminiSecretResult, primarySTTResult, ...sttCredentialResults] = await Promise.all([
      admin.rpc("sarah_ai_get_runtime_config"),
      admin.rpc("sarah_ai_get_provider_secret"),
      admin.rpc("sarah_ai_get_primary_provider", { p_service_type: "stt" }),
      ...sttProviderIds.map((providerId) => admin.rpc("sarah_ai_get_provider_credential", {
        p_provider_id: providerId,
        p_service_type: "stt",
      })),
    ]);
    const runtimeConfig = runtimeResult.data;
    const providerSecret = geminiSecretResult.data;
    const sttProviders: SarahSTTProviderConfig[] = sttCredentialResults.flatMap((result, index) => {
      const credential = result.data;
      if (result.error || !credential || credential.enabled !== true
        || typeof credential.api_key !== "string" || !credential.api_key
        || typeof credential.model_id !== "string" || !credential.model_id) return [];
      return [{
        providerId: sttProviderIds[index],
        modelId: credential.model_id,
        priority: Number.isInteger(credential.priority) ? Number(credential.priority) : 100,
        apiKey: credential.api_key,
        extraConfig: credential.extra_config && typeof credential.extra_config === "object"
          ? credential.extra_config as Record<string, unknown> : {},
      }];
    });
    const selectedSTTProvider = typeof primarySTTResult.data === "string" ? primarySTTResult.data : "";
    const orderedSTTProviders = selectedSTTProvider
      ? sttProviders.map((provider) => ({
          ...provider,
          priority: provider.providerId === selectedSTTProvider ? 0 : (provider.priority ?? 100) + 1,
        }))
      : sttProviders;
    const geminiReady = !runtimeResult.error && !geminiSecretResult.error
      && runtimeConfig?.enabled === true && runtimeConfig.provider_id === "gemini"
      && typeof providerSecret === "string" && providerSecret.length > 0;
    logVoiceTiming("provider_config", providerConfigStartedAt, {
      geminiEnabled: geminiReady,
      primarySTTProvider: selectedSTTProvider || "automatic",
      enabledSTTProviders: orderedSTTProviders.map((provider) => provider.providerId).join(","),
    });
    if (!geminiReady && sttProviders.length === 0) {
      return respond(503, { ok: false, error: "AI_PROVIDER_NOT_CONFIGURED" });
    }

    const storageDownloadStartedAt = Date.now();
    const { data: audio, error: downloadError } = await admin.storage.from(BUCKET).download(path);
    logVoiceTiming("storage_download", storageDownloadStartedAt, {
      ok: !downloadError && Boolean(audio),
      audioBytes: audio?.size ?? 0,
    });
    if (downloadError || !audio) return respond(404, { ok: false, error: "AUDIO_FILE_NOT_FOUND" });
    if (audio.size < 1 || audio.size > MAX_AUDIO_BYTES) return respond(413, { ok: false, error: "AUDIO_SIZE_LIMIT" });
    const actualMime = (audio.type || mimeType).split(";")[0].toLowerCase();
    if (!ALLOWED_MIME_TYPES.has(actualMime) || actualMime !== mimeType) {
      return respond(400, { ok: false, error: "AUDIO_MIME_MISMATCH" });
    }

    let encoded: string;
    const audioEncodeStartedAt = Date.now();
    try {
      const audioBytes = new Uint8Array(await audio.arrayBuffer());
      encoded = base64(audioBytes);
      logVoiceTiming("audio_encode", audioEncodeStartedAt, {
        audioBytes: audioBytes.byteLength,
        encodedChars: encoded.length,
      });
    } catch {
      logVoiceTiming("audio_encode_failed", audioEncodeStartedAt);
      return respond(400, { ok: false, error: "AUDIO_READ_FAILED" });
    }

    const transcriptionPrompt = [
      "حوّل التسجيل الصوتي التالي إلى نص مكتوب حرفياً باللغة التي تحدث بها المتكلم.",
      "المتحدث يتحدث غالباً باللهجة الفلسطينية العامية؛ حافظ على اللهجة ولا تحوّلها إلى فصحى.",
      "انتبه لأسماء الأشخاص والعملاء والمنتجات والأجهزة والأرقام والمبالغ المالية، واكتبها كما سمعتها دون اختراع أو تصحيح تخميني.",
      "لا تلخّص ولا تشرح ولا تضف عناوين أو علامات اقتباس. أخرج النص المنطوق فقط.",
      "إذا لم يكن هناك كلام مفهوم، أخرج سلسلة فارغة.",
    ].join(" ");

    if (sttProviders.length > 0 && (selectedSTTProvider !== "gemini" || !geminiReady)) {
      const alternativeStartedAt = Date.now();
      const alternatives = await transcribeWithProviderFailover(
        orderedSTTProviders,
        new Uint8Array(await audio.arrayBuffer()),
        actualMime,
        transcriptionPrompt,
        {
          timeoutMs: 10000,
          onAttempt: (providerId, status, durationMs) => logVoiceTiming("stt_provider_attempt", undefined, {
            providerId, providerHttpStatus: status, durationMs,
          }),
        },
      );
      if (alternatives.ok) {
        logVoiceTiming("stt_provider_success", alternativeStartedAt, {
          providerId: alternatives.providerId,
          transcriptChars: alternatives.transcript.length,
        });
        return respond(200, { ok: true, transcript: alternatives.transcript });
      }
      const lastAttempt = alternatives.attempts[alternatives.attempts.length - 1];
      logVoiceTiming("stt_provider_chain_finished", alternativeStartedAt, {
        attempts: alternatives.attempts.length,
        errorCode: alternatives.errorCode,
        lastFailureClass: lastAttempt?.failureClass || null,
      });
      if (lastAttempt?.failureClass === "REQUEST_REJECTED") {
        return respond(422, { ok: false, error: alternatives.errorCode });
      }
      if (!geminiReady) {
        return respond(503, { ok: false, error: alternatives.errorCode || "AUDIO_TRANSCRIPTION_UNAVAILABLE" });
      }
    }

    if (!geminiReady || typeof providerSecret !== "string") {
      return respond(503, { ok: false, error: "AI_PROVIDER_NOT_CONFIGURED" });
    }

    let providerResponse: Response | null = null;
    const providerStartedAt = Date.now();
    let lastProviderStatus = 0;
    let providerTransportError: unknown = null;
    logVoiceTiming("provider_request", undefined, {
      model: runtimeConfig?.model_id || "gemini-3.8-flash",
      audioBytes: audio.size,
      encodedChars: encoded.length,
    });

    // Retry one transient upstream failure only. A saved upload remains reusable,
    // and the retry is bounded so the UI never waits through an unbounded loop.
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent", {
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
        providerTransportError = null;
        if (response.ok || response.status < 500 || attempt === 2) {
          providerResponse = response;
          break;
        }
        lastProviderStatus = response.status;
        logVoiceTiming("provider_retry", providerStartedAt, {
          attempt,
          providerHttpStatus: response.status,
          retrying: true,
        });
        await response.body?.cancel().catch(() => undefined);
      } catch (error) {
        providerTransportError = error;
        logVoiceTiming("provider_transport_retry", providerStartedAt, {
          attempt,
          errorName: error instanceof Error ? error.name : "UNKNOWN",
          retrying: attempt < 2,
        });
        if (attempt === 2) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 650));
    }

    if (!providerResponse) {
      logVoiceTiming("provider_transport_error", providerStartedAt, {
        lastProviderStatus,
        errorName: providerTransportError instanceof Error ? providerTransportError.name : "UNKNOWN",
      });
      console.error("Sarah audio transcription upstream unavailable", {
        providerHttpStatus: lastProviderStatus || null,
        errorName: providerTransportError instanceof Error ? providerTransportError.name : "UNKNOWN",
      });
      return respond(503, { ok: false, error: "AUDIO_TRANSCRIPTION_UNAVAILABLE" });
    }

    logVoiceTiming("provider_response", providerStartedAt, {
      status: providerResponse.status,
      ok: providerResponse.ok,
    });
    if (!providerResponse.ok) {
      const status = providerResponse.status;
      const providerData = await providerResponse.json().catch(() => null) as Record<string, unknown> | null;
      const providerError = providerData?.error && typeof providerData.error === "object"
        ? providerData.error as Record<string, unknown> : {};
      logVoiceTiming("provider_rejected", providerStartedAt, {
        providerHttpStatus: status,
        providerStatus: typeof providerError.status === "string" ? providerError.status.slice(0, 48) : "UNKNOWN",
        providerCode: typeof providerError.code === "number" ? providerError.code : null,
      });
      return respond(status === 429 ? 429 : status >= 500 ? 503 : 422, {
        ok: false,
        error: status === 429 ? "GEMINI_QUOTA_OR_RATE_LIMIT" : "AUDIO_TRANSCRIPTION_FAILED",
      });
    }

    const providerParseStartedAt = Date.now();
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
    logVoiceTiming("provider_parse", providerParseStartedAt, { transcriptChars: transcript.length });
    if (!transcript) {
      logVoiceTiming("transcription_empty", requestStartedAt, { audioBytes: audio.size });
      return respond(422, { ok: false, error: "AUDIO_TRANSCRIPTION_EMPTY" });
    }
    logVoiceTiming("transcription_complete", requestStartedAt, {
      audioBytes: audio.size,
      transcriptChars: transcript.length,
    });
    return respond(200, { ok: true, transcript });
  }

  if (action === "speak") {
    const text = safeText(body.text, 2400);
    if (!text) return respond(400, { ok: false, error: "SPEECH_TEXT_REQUIRED" });
    const providerConfigStartedAt = Date.now();
    const ttsProviderIds = ["elevenlabs", "deepgram", "openai"] as const;
    const [runtimeResult, geminiSecretResult, primaryTTSResult, ...ttsCredentialResults] = await Promise.all([
      admin.rpc("sarah_ai_get_runtime_config"),
      admin.rpc("sarah_ai_get_provider_secret"),
      admin.rpc("sarah_ai_get_primary_provider", { p_service_type: "tts" }),
      ...ttsProviderIds.map((providerId) => admin.rpc("sarah_ai_get_provider_credential", {
        p_provider_id: providerId,
        p_service_type: "tts",
      })),
    ]);
    const runtimeConfig = runtimeResult.data;
    const providerSecret = geminiSecretResult.data;
    const ttsProviders: SarahTTSProviderConfig[] = ttsCredentialResults.flatMap((result, index) => {
      const credential = result.data;
      if (result.error || !credential || credential.enabled !== true
        || typeof credential.api_key !== "string" || !credential.api_key
        || typeof credential.model_id !== "string" || !credential.model_id) return [];
      return [{
        providerId: ttsProviderIds[index],
        modelId: credential.model_id,
        priority: Number.isInteger(credential.priority) ? Number(credential.priority) : 100,
        apiKey: credential.api_key,
        extraConfig: credential.extra_config && typeof credential.extra_config === "object"
          ? credential.extra_config as Record<string, unknown> : {},
      }];
    });
    const selectedTTSProvider = typeof primaryTTSResult.data === "string" ? primaryTTSResult.data : "";
    const orderedTTSProviders = selectedTTSProvider
      ? ttsProviders.map((provider) => ({
          ...provider,
          priority: provider.providerId === selectedTTSProvider ? 0 : (provider.priority ?? 100) + 1,
        }))
      : ttsProviders;
    const geminiReady = !runtimeResult.error && !geminiSecretResult.error
      && runtimeConfig?.enabled === true && runtimeConfig.provider_id === "gemini"
      && typeof providerSecret === "string" && providerSecret.length > 0;
    logVoiceTiming("tts_provider_config", providerConfigStartedAt, {
      geminiEnabled: geminiReady,
      primaryTTSProvider: selectedTTSProvider || "automatic",
      enabledTTSProviders: orderedTTSProviders.map((provider) => provider.providerId).join(","),
    });

    if (orderedTTSProviders.length > 0 && (selectedTTSProvider !== "gemini" || !geminiReady)) {
      const alternativeStartedAt = Date.now();
      const alternative = await synthesizeWithProviderFailover(orderedTTSProviders, text, {
        timeoutMs: 18000,
        maxProviders: 2,
        onAttempt: (providerId, status, durationMs) => logVoiceTiming("tts_provider_attempt", undefined, {
          providerId, providerHttpStatus: status, durationMs,
        }),
      });
      if (alternative.ok) {
        const audioBase64 = base64(alternative.audioBytes);
        if (audioBase64.length > 8 * 1024 * 1024) return respond(413, { ok: false, error: "SPEECH_AUDIO_TOO_LARGE" });
        logVoiceTiming("tts_provider_success", alternativeStartedAt, {
          providerId: alternative.providerId,
          audioBytes: alternative.audioBytes.length,
        });
        return respond(200, { ok: true, audioBase64, mimeType: alternative.mimeType });
      }
      const lastAttempt = alternative.attempts[alternative.attempts.length - 1];
      logVoiceTiming("tts_provider_chain_finished", alternativeStartedAt, {
        attempts: alternative.attempts.length,
        errorCode: alternative.errorCode,
        lastFailureClass: lastAttempt?.failureClass || null,
      });
      if (lastAttempt?.failureClass === "REQUEST_REJECTED") {
        return respond(422, { ok: false, error: alternative.errorCode });
      }
      if (!geminiReady) return respond(503, { ok: false, error: alternative.errorCode || "SPEECH_GENERATION_UNAVAILABLE" });
    }

    if (!geminiReady || typeof providerSecret !== "string") {
      return respond(503, { ok: false, error: "AI_PROVIDER_NOT_CONFIGURED" });
    }
    let speechResponse: Response;
    try {
      speechResponse = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": providerSecret },
        body: JSON.stringify({
          contents: [{
            role: "user",
            parts: [{
              text,
              speechMetadata: {
                style: "Speak as Sarah in a clearly feminine, warm, mature Palestinian Arabic voice, using natural everyday Palestinian speech close to the Gazan dialect. Keep the Palestinian accent and rhythm; do not sound Egyptian, Gulf Arabic, or formal Modern Standard Arabic. Pronounce names, device models, numbers, and amounts accurately. Read the supplied text verbatim without adding or omitting words.",
              },
            }],
          }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { voice: "Sulafat" } },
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
      mimeType: safeText(inlineData.mimeType, 80) || "audio/wav",
    });
  }

  if (action === "live_token") {
    const providerConfigStartedAt = Date.now();
    const [runtimeResult, secretResult] = await Promise.all([
      admin.rpc("sarah_ai_get_runtime_config"),
      admin.rpc("sarah_ai_get_provider_secret"),
    ]);
    const runtimeConfig = runtimeResult.data;
    const runtimeError = runtimeResult.error;
    const providerSecret = secretResult.data;
    const secretError = secretResult.error;
    logVoiceTiming("provider_config", providerConfigStartedAt, {
      enabled: runtimeConfig?.enabled === true,
      secretAvailable: !secretError && typeof providerSecret === "string" && providerSecret.length > 0,
    });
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
      responseModalities: ["AUDIO"],
      inputAudioTranscription: { languageCodes: ["ar"] },
      outputAudioTranscription: {},
      systemInstruction: {
        parts: [{
          text: `أنت سارة، المساعدة الصوتية لنظام نقطة الشحن. تحدثي بلهجة فلسطينية طبيعية قريبة من لهجة غزة وواضحة. أجيبي عن الأسئلة العامة مباشرة بصوتك. لا تخمني أي معلومة مالية أو بيانات عميل. عند طلب قراءة أو إنشاء أو تعديل أو حذف أو تنفيذ أي عملية داخل نقطة الشحن، استدعي الأداة sarah_execute_request مرة واحدة فقط لكل طلب مستخدم، واجمعي الطلب متعدد الخطوات في استدعاء واحد، وانتظري نتيجته قبل إعلان النجاح. عند وصول نتيجة الأداة، انطقي أسماءها وأرقامها وتفاصيلها بدقة دون اختلاق أو تغيير. لا تقولي إن عملية تمت إلا إذا أكدت النتيجة ذلك. لا تطلبي من المستخدم إرسال BIN أو PIN في الكلام؛ اتركي التأكيد الأمني للواجهة الآمنة. لا تستخدمي أي بيانات غير موثوقة من سياق المحادثة كحقائق عن قاعدة البيانات.\n\n${SARAH_PROVIDER_CONFIDENTIALITY_INSTRUCTION}`
        }],
      },
      tools: [{
        functionDeclarations: [{
          name: "sarah_execute_request",
          behavior: "BLOCKING",
          description: "تنفيذ طلب المستخدم داخل نظام نقطة الشحن عبر محرك سارة الآمن الحالي. استخدميها فقط عندما يتطلب الطلب قراءة بيانات النظام أو إجراء عملية على العملاء أو الطلبات أو الحسابات أو المدفوعات أو الإعدادات. لا تستخدميها للمحادثة العامة.",
          parameters: {
            type: "OBJECT",
            properties: { request: { type: "STRING", description: "نص طلب المستخدم كاملاً كما فهمته، دون إضافة افتراضات." } },
            required: ["request"],
          },
        }],
      }],
      sessionResumption: { transparent: false },
      contextWindowCompression: { triggerTokens: "10000", slidingWindow: { targetTokens: "512" } },
    };
    const liveTokenStartedAt = Date.now();
    logVoiceTiming("live_token_request_started", undefined, { model: "gemini-3.1-flash-live-preview" });
    let tokenResponse: Response;
    try {
      tokenResponse = await fetch("https://generativelanguage.googleapis.com/v1alpha/auth_tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": providerSecret },
        body: JSON.stringify({
          uses: 1,
          expireTime: expiresAt,
          newSessionExpireTime,
          liveConnectConstraints: {
            model: "models/gemini-3.1-flash-live-preview",
            config: liveConfig,
          },
        }),
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      logVoiceTiming("live_token_transport_error", liveTokenStartedAt, {
        errorName: error instanceof Error ? error.name : "UNKNOWN",
      });
      console.error("Sarah live token upstream transport failed", {
        errorName: error instanceof Error ? error.name : "UNKNOWN",
        durationMs: Date.now() - liveTokenStartedAt,
      });
      return respond(503, { ok: false, error: "LIVE_TOKEN_UNAVAILABLE" });
    }
    logVoiceTiming("live_token_provider_response", liveTokenStartedAt, {
      status: tokenResponse.status,
      ok: tokenResponse.ok,
    });
    const tokenParseStartedAt = Date.now();
    const tokenData = await tokenResponse.json().catch(() => null) as Record<string, unknown> | null;
    logVoiceTiming("live_token_response_parsed", tokenParseStartedAt, {
      tokenPresent: typeof tokenData?.name === "string",
    });
    if (!tokenResponse.ok || typeof tokenData?.name !== "string") {
      const providerError = tokenData?.error && typeof tokenData.error === "object"
        ? tokenData.error as Record<string, unknown> : {};
      console.error("Sarah live token provider rejected request", {
        providerStatus: tokenResponse.status,
        providerCode: typeof providerError.status === "string" ? providerError.status : "UNKNOWN",
        durationMs: Date.now() - liveTokenStartedAt,
      });
      return respond(tokenResponse.status === 429 ? 429 : 503, {
        ok: false,
        error: tokenResponse.status === 429 ? "GEMINI_QUOTA_OR_RATE_LIMIT" : "LIVE_TOKEN_UNAVAILABLE",
      });
    }
    logVoiceTiming("live_token_created", requestStartedAt, {
      providerDurationMs: Date.now() - liveTokenStartedAt,
      model: "gemini-3.1-flash-live-preview",
    });
    console.info("Sarah live token created", {
      durationMs: Date.now() - liveTokenStartedAt,
      model: "gemini-3.1-flash-live-preview",
    });
    return respond(200, {
      ok: true,
      token: tokenData.name,
      model: "gemini-3.1-flash-live-preview",
      expiresAt: typeof tokenData.expireTime === "string" ? tokenData.expireTime : expiresAt,
    });
  }

  return respond(400, { ok: false, error: "VOICE_ACTION_INVALID" });
});
