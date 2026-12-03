import { config } from "../../config/env";
import { getFreshSupabaseAuthToken, getStoredSupabaseAuthSession } from "../supabase/client";
import { recordSarahDiagnostic } from "./sarahDiagnosticsJournal";

const BUCKET = "sarah-voice-messages";
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const MAX_AUDIO_DURATION_MS = 120000;

type PreparedLiveToken = { token: string; model: string; expiresAt: number; startBy: number };
const preparedLiveTokens = new Map<string, PreparedLiveToken>();
const ALLOWED_MIME_TYPES = new Set([
  "audio/webm", "audio/mp4", "audio/ogg", "audio/wav",
  "audio/mpeg", "audio/aac", "audio/3gpp",
]);

const assertAccount = (expectedAuthUserId: string) => {
  if (!expectedAuthUserId || getStoredSupabaseAuthSession()?.user?.id !== expectedAuthUserId) {
    throw new Error("ACCOUNT_CHANGED");
  }
};

const tokenFor = async (expectedAuthUserId: string) => {
  assertAccount(expectedAuthUserId);
  const authStartedAt = performance.now();
  const auth = await getFreshSupabaseAuthToken();
  recordSarahDiagnostic("voice_auth", auth.token ? "token_ready" : "token_missing", `durationMs=${Math.round(performance.now() - authStartedAt)}`);
  if (!auth.token) throw new Error(auth.reason || "AUTH_SESSION_REQUIRED");
  assertAccount(expectedAuthUserId);
  const encoded = auth.token.split(".")[1] || "";
  let subject = "";
  try {
    const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")));
    subject = typeof payload.sub === "string" ? payload.sub : "";
  } catch { subject = ""; }
  if (subject !== expectedAuthUserId) throw new Error("ACCOUNT_CHANGED");
  return auth.token;
};

const cleanBase = () => {
  if (!config.supabaseUrl || !config.supabaseAnonKey) throw new Error("SUPABASE_NOT_CONFIGURED");
  return config.supabaseUrl.replace(/\/+$/, "");
};

const extensionFor = (mimeType: string) => {
  const base = mimeType.split(";")[0].trim().toLowerCase();
  const map: Record<string, string> = {
    "audio/webm": "webm",
    "audio/mp4": "m4a",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/mpeg": "mp3",
    "audio/aac": "aac",
    "audio/3gpp": "3gp",
  };
  const extension = map[base];
  if (!extension) throw new Error("AUDIO_FORMAT_UNSUPPORTED");
  return { base, extension };
};

const encodedPath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

const pcm16ToWav = (bytes: Uint8Array, sampleRate = 24000): Blob => {
  const buffer = new ArrayBuffer(44 + bytes.length);
  const view = new DataView(buffer);
  const write = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index++) view.setUint8(offset + index, value.charCodeAt(index));
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + bytes.length, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, bytes.length, true);
  new Uint8Array(buffer, 44).set(bytes);
  return new Blob([buffer], { type: "audio/wav" });
};

const invokeVoiceFunction = async <T>(
  expectedAuthUserId: string,
  payload: Record<string, unknown>,
): Promise<T> => {
  const requestStartedAt = performance.now();
  const action = typeof payload.action === "string" ? payload.action : "unknown";
  const token = await tokenFor(expectedAuthUserId);
  const fetchStartedAt = performance.now();
  let response: Response;
  try {
      response = await fetch(`${cleanBase()}/functions/v1/sarah-ai-voice`, {
        method: "POST",
        headers: {
          apikey: config.supabaseAnonKey,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        cache: "no-store",
        ...((action === "preflight" || action === "live_token") ? { signal: AbortSignal.timeout(22000) } : {}),
      });
  } catch (error) {
    recordSarahDiagnostic("voice_edge", "transport_failed", `action=${action}; fetchMs=${Math.round(performance.now() - fetchStartedAt)}; totalMs=${Math.round(performance.now() - requestStartedAt)}; error=${error instanceof Error ? error.name : "UNKNOWN"}`);
    throw error;
  }
  assertAccount(expectedAuthUserId);
  recordSarahDiagnostic("voice_edge", `http_${response.status}`, `action=${action}; fetchMs=${Math.round(performance.now() - fetchStartedAt)}; totalMs=${Math.round(performance.now() - requestStartedAt)}`);
  const parseStartedAt = performance.now();
  const data = await response.json().catch(() => null) as Record<string, unknown> | null;
  recordSarahDiagnostic("voice_edge_parse", data ? "completed" : "invalid_json", `action=${action}; parseMs=${Math.round(performance.now() - parseStartedAt)}`);
  if (!response.ok || data?.ok !== true) {
    const code = typeof data?.error === "string" ? data.error : "SARAH_VOICE_REQUEST_FAILED";
    recordSarahDiagnostic("voice_edge_response", code, `action=${action}; status=${response.status}`);
    const failure = new Error(code) as Error & { code?: string; status?: number };
    failure.code = code;
    failure.status = response.status;
    throw failure;
  }
  return data as T;
};

export type SarahVoiceUpload = {
  path: string;
  mimeType: string;
  durationMs: number;
  sizeBytes: number;
};

export const sarahVoiceService = {
  async upload(
    expectedAuthUserId: string,
    conversationDate: string,
    blob: Blob,
    durationMs: number,
  ): Promise<SarahVoiceUpload> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(conversationDate)) throw new Error("INVALID_CONVERSATION_DATE");
    if (!(blob instanceof Blob) || blob.size < 1 || blob.size > MAX_AUDIO_BYTES) throw new Error("AUDIO_SIZE_LIMIT");
    if (!Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > MAX_AUDIO_DURATION_MS) {
      throw new Error("AUDIO_DURATION_LIMIT");
    }
    const { base, extension } = extensionFor(blob.type || "audio/webm");
    if (!ALLOWED_MIME_TYPES.has(base)) throw new Error("AUDIO_FORMAT_UNSUPPORTED");
    const uploadStartedAt = performance.now();
    const token = await tokenFor(expectedAuthUserId);
    const path = `${expectedAuthUserId}/${conversationDate}/${crypto.randomUUID()}.${extension}`;
    let response: Response;
    try {
      response = await fetch(
        `${cleanBase()}/storage/v1/object/${BUCKET}/${encodedPath(path)}`,
        {
          method: "POST",
          headers: {
            apikey: config.supabaseAnonKey,
            Authorization: `Bearer ${token}`,
            "Content-Type": base,
            "x-upsert": "false",
            "cache-control": "0",
          },
          body: blob,
          cache: "no-store",
        },
      );
    } catch (error) {
      recordSarahDiagnostic("voice_upload", "transport_failed", `durationMs=${Math.round(performance.now() - uploadStartedAt)}; bytes=${blob.size}; error=${error instanceof Error ? error.name : "UNKNOWN"}`);
      throw error;
    }
    assertAccount(expectedAuthUserId);
    recordSarahDiagnostic("voice_upload", response.ok ? "completed" : "failed", `status=${response.status}; durationMs=${Math.round(performance.now() - uploadStartedAt)}; bytes=${blob.size}; audioMs=${durationMs}`);
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(response.status === 413 ? "AUDIO_SIZE_LIMIT" : `AUDIO_UPLOAD_FAILED_${response.status}_${body.slice(0, 100)}`);
    }
    return { path, mimeType: base, durationMs, sizeBytes: blob.size };
  },

  clearPreparedSession(): void {
    preparedLiveTokens.clear();
  },

  async prepareSession(expectedAuthUserId: string): Promise<void> {
    const startedAt = performance.now();
    preparedLiveTokens.clear();
    const result = await invokeVoiceFunction<{
      ready?: boolean;
      liveToken?: string;
      model?: string;
      expiresAt?: string;
      newSessionExpireTime?: string;
    }>(expectedAuthUserId, { action: "preflight" });
    const expiresAt = typeof result.expiresAt === "string" ? Date.parse(result.expiresAt) : NaN;
    const startBy = typeof result.newSessionExpireTime === "string" ? Date.parse(result.newSessionExpireTime) : NaN;
    if (result.ready !== true || typeof result.liveToken !== "string" || !result.liveToken
      || typeof result.model !== "string" || !result.model
      || !Number.isFinite(expiresAt) || !Number.isFinite(startBy)
      || expiresAt <= Date.now() || startBy <= Date.now()) {
      throw new Error("VOICE_PROVIDER_PREFLIGHT_UNAVAILABLE");
    }
    preparedLiveTokens.set(expectedAuthUserId, { token: result.liveToken, model: result.model, expiresAt, startBy });
    recordSarahDiagnostic("voice_preflight", "ready", `durationMs=${Math.round(performance.now() - startedAt)}; liveTokenPrepared=true`);
  },

  async transcribe(expectedAuthUserId: string, path: string, mimeType: string): Promise<string> {
    if (!ALLOWED_MIME_TYPES.has(mimeType)) throw new Error("AUDIO_FORMAT_UNSUPPORTED");
    const startedAt = performance.now();
    try {
      const result = await invokeVoiceFunction<{ transcript?: string }>(expectedAuthUserId, {
        action: "transcribe",
        path,
        mimeType,
      });
      const transcript = typeof result.transcript === "string" ? result.transcript.trim() : "";
      if (!transcript) throw new Error("AUDIO_TRANSCRIPTION_EMPTY");
      recordSarahDiagnostic("voice_transcription", "completed", `durationMs=${Math.round(performance.now() - startedAt)}; transcriptChars=${transcript.length}`);
      return transcript;
    } catch (error) {
      const rawCode = error instanceof Error ? error.message : "";
      const code = /^[A-Z0-9_]{1,80}$/.test(rawCode) ? rawCode : "UNKNOWN";
      recordSarahDiagnostic("voice_transcription", "failed", `durationMs=${Math.round(performance.now() - startedAt)}; code=${code}`);
      throw error;
    }
  },

  async download(expectedAuthUserId: string, path: string): Promise<Blob> {
    assertAccount(expectedAuthUserId);
    if (!path.startsWith(`${expectedAuthUserId}/`)) throw new Error("AUDIO_PATH_FORBIDDEN");
    const token = await tokenFor(expectedAuthUserId);
    const response = await fetch(
      `${cleanBase()}/storage/v1/object/authenticated/${BUCKET}/${encodedPath(path)}`,
      {
        headers: { apikey: config.supabaseAnonKey, Authorization: `Bearer ${token}` },
        cache: "no-store",
      },
    );
    assertAccount(expectedAuthUserId);
    if (!response.ok) throw new Error("AUDIO_DOWNLOAD_FAILED");
    return response.blob();
  },

  async remove(expectedAuthUserId: string, paths: string[]): Promise<void> {
    if (!paths.length) return;
    assertAccount(expectedAuthUserId);
    const safePaths = paths.filter((path) => path.startsWith(`${expectedAuthUserId}/`));
    if (!safePaths.length) return;
    const token = await tokenFor(expectedAuthUserId);
    for (let offset = 0; offset < safePaths.length; offset += 100) {
      const response = await fetch(`${cleanBase()}/storage/v1/object/${BUCKET}`, {
        method: "DELETE",
        headers: {
          apikey: config.supabaseAnonKey,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prefixes: safePaths.slice(offset, offset + 100) }),
        cache: "no-store",
      });
      assertAccount(expectedAuthUserId);
      if (!response.ok) throw new Error("AUDIO_DELETE_FAILED");
    }
  },

  async speak(expectedAuthUserId: string, text: string): Promise<Blob> {
    const clean = text.trim();
    if (!clean || clean.length > 2400) throw new Error("SPEECH_TEXT_LIMIT");
    const result = await invokeVoiceFunction<{
      audioBase64?: string;
      mimeType?: string;
    }>(expectedAuthUserId, { action: "speak", text: clean });
    if (typeof result.audioBase64 !== "string" || !result.audioBase64) throw new Error("SPEECH_AUDIO_EMPTY");
    const binary = atob(result.audioBase64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    const mimeType = typeof result.mimeType === "string" ? result.mimeType : "audio/wav";
    return /audio\/(?:pcm|l16)/i.test(mimeType) ? pcm16ToWav(bytes) : new Blob([bytes], { type: mimeType });
  },

  async requestLiveToken(expectedAuthUserId: string): Promise<{ token: string; model: string; expiresAt: string }> {
    assertAccount(expectedAuthUserId);
    const prepared = preparedLiveTokens.get(expectedAuthUserId);
    preparedLiveTokens.delete(expectedAuthUserId);
    if (prepared && Date.now() < prepared.startBy && Date.now() < prepared.expiresAt) {
      recordSarahDiagnostic("voice_live_token", "prefetched_reused");
      return { token: prepared.token, model: prepared.model, expiresAt: new Date(prepared.expiresAt).toISOString() };
    }
    recordSarahDiagnostic("voice_live_token", "prefetch_expired_or_missing");
    return invokeVoiceFunction(expectedAuthUserId, { action: "live_token" });
  },
};
