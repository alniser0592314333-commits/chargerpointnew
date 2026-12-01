import { config } from "../../config/env";
import { getFreshSupabaseAuthToken, getStoredSupabaseAuthSession } from "../supabase/client";

const BUCKET = "sarah-voice-messages";
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const MAX_AUDIO_DURATION_MS = 120000;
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
  const auth = await getFreshSupabaseAuthToken();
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

const invokeVoiceFunction = async <T>(
  expectedAuthUserId: string,
  payload: Record<string, unknown>,
): Promise<T> => {
  const token = await tokenFor(expectedAuthUserId);
  const response = await fetch(`${cleanBase()}/functions/v1/sarah-ai-voice`, {
    method: "POST",
    headers: {
      apikey: config.supabaseAnonKey,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    cache: "no-store",
  });
  assertAccount(expectedAuthUserId);
  const data = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok || data?.ok !== true) {
    const code = typeof data?.error === "string" ? data.error : "SARAH_VOICE_REQUEST_FAILED";
    throw new Error(code);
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
    const token = await tokenFor(expectedAuthUserId);
    const path = `${expectedAuthUserId}/${conversationDate}/${crypto.randomUUID()}.${extension}`;
    const response = await fetch(
      `${cleanBase()}/storage/v1/object/${BUCKET}/${encodedPath(path)}`,
      {
        method: "POST",
        headers: {
          apikey: config.supabaseAnonKey,
          Authorization: `Bearer ${token}`,
          "Content-Type": base,
          "x-upsert": "false",
          "cache-control": "private, max-age=0",
        },
        body: blob,
        cache: "no-store",
      },
    );
    assertAccount(expectedAuthUserId);
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(response.status === 413 ? "AUDIO_SIZE_LIMIT" : `AUDIO_UPLOAD_FAILED_${response.status}_${body.slice(0, 100)}`);
    }
    return { path, mimeType: base, durationMs, sizeBytes: blob.size };
  },

  async transcribe(expectedAuthUserId: string, path: string, mimeType: string): Promise<string> {
    if (!ALLOWED_MIME_TYPES.has(mimeType)) throw new Error("AUDIO_FORMAT_UNSUPPORTED");
    const result = await invokeVoiceFunction<{ transcript?: string }>(expectedAuthUserId, {
      action: "transcribe",
      path,
      mimeType,
    });
    const transcript = typeof result.transcript === "string" ? result.transcript.trim() : "";
    if (!transcript) throw new Error("AUDIO_TRANSCRIPTION_EMPTY");
    return transcript;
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

  async requestLiveToken(expectedAuthUserId: string): Promise<{ token: string; model: string; expiresAt: string }> {
    return invokeVoiceFunction(expectedAuthUserId, { action: "live_token" });
  },
};
