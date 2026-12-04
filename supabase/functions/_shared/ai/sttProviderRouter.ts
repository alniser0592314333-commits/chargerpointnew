import { executeProviderChain, type ProviderHttpResult } from "./providerFailover.ts";

export type SarahSTTProviderConfig = {
  providerId: "groq" | "deepgram" | "elevenlabs" | "openai" | "cloudflare";
  modelId: string;
  priority?: number;
  apiKey: string;
  extraConfig?: Record<string, unknown>;
};

const providerOrder: SarahSTTProviderConfig["providerId"][] = [
  "groq", "deepgram", "cloudflare", "elevenlabs", "openai",
];

const encodeBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
  }
  return btoa(binary);
};

const retryAfterMs = (response: Response): number | undefined => {
  const value = response.headers.get("retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, 15 * 60_000) : undefined;
};

const json = async (response: Response): Promise<Record<string, unknown> | null> => {
  try {
    const value = await response.json();
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : null;
  } catch { return null; }
};

const transcriptFrom = (providerId: string, payload: Record<string, unknown> | null): string => {
  if (!payload) return "";
  if (providerId === "deepgram") {
    const results = payload.results && typeof payload.results === "object" ? payload.results as Record<string, unknown> : {};
    const channels = Array.isArray(results.channels) ? results.channels : [];
    const channel = channels[0] && typeof channels[0] === "object" ? channels[0] as Record<string, unknown> : {};
    const alternatives = Array.isArray(channel.alternatives) ? channel.alternatives : [];
    const first = alternatives[0] && typeof alternatives[0] === "object" ? alternatives[0] as Record<string, unknown> : {};
    return typeof first.transcript === "string" ? first.transcript.trim().slice(0, 6000) : "";
  }
  if (providerId === "cloudflare") {
    const result = payload.result && typeof payload.result === "object" ? payload.result as Record<string, unknown> : payload;
    return typeof result.text === "string" ? result.text.trim().slice(0, 6000) : "";
  }
  return typeof payload.text === "string" ? payload.text.trim().slice(0, 6000) : "";
};

async function requestTranscript(
  provider: SarahSTTProviderConfig,
  audioBytes: Uint8Array,
  mimeType: string,
  prompt: string,
  signal: AbortSignal,
): Promise<ProviderHttpResult<string>> {
  let response: Response;
  const audioBlob = new Blob([audioBytes.slice().buffer as ArrayBuffer], { type: mimeType });

  if (provider.providerId === "deepgram") {
    const url = new URL("https://api.deepgram.com/v1/listen");
    url.searchParams.set("model", provider.modelId);
    url.searchParams.set("language", "ar");
    url.searchParams.set("smart_format", "false");
    response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Token ${provider.apiKey}`, "Content-Type": mimeType },
      body: audioBlob,
      signal,
    });
  } else if (provider.providerId === "cloudflare") {
    const accountId = typeof provider.extraConfig?.accountId === "string" ? provider.extraConfig.accountId : "";
    if (!/^[a-f0-9]{32}$/.test(accountId)) {
      return { ok: false, status: 400, errorCode: "CLOUDFLARE_ACCOUNT_ID_REQUIRED" };
    }
    response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${provider.modelId}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${provider.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ audio: encodeBase64(audioBytes) }),
        signal,
      },
    );
  } else {
    const form = new FormData();
    const extension = mimeType === "audio/webm" ? "webm" : mimeType === "audio/mp4" ? "m4a" : mimeType === "audio/ogg" ? "ogg" : mimeType === "audio/wav" ? "wav" : mimeType === "audio/mpeg" ? "mp3" : mimeType === "audio/aac" ? "aac" : "3gp";
    form.set("file", audioBlob, `sarah-voice-recording.${extension}`);
    const endpoint = provider.providerId === "elevenlabs"
      ? "https://api.elevenlabs.io/v1/speech-to-text"
      : provider.providerId === "openai"
      ? "https://api.openai.com/v1/audio/transcriptions"
      : "https://api.groq.com/openai/v1/audio/transcriptions";
    const headers: Record<string, string> = provider.providerId === "elevenlabs"
      ? { "xi-api-key": provider.apiKey }
      : { Authorization: `Bearer ${provider.apiKey}` };
    if (provider.providerId === "elevenlabs") {
      form.set("model_id", provider.modelId);
      form.set("language_code", "ara");
    } else {
      form.set("model", provider.modelId);
      form.set("language", "ar");
      form.set("prompt", prompt);
      form.set("response_format", "json");
    }
    response = await fetch(endpoint, { method: "POST", headers, body: form, signal });
  }

  if (!response.ok) {
    const status = response.status;
    await response.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      status,
      errorCode: status === 429 ? "PROVIDER_QUOTA_OR_RATE_LIMIT"
        : status === 401 || status === 403 ? "PROVIDER_CREDENTIAL_REJECTED"
        : status >= 500 ? "PROVIDER_UPSTREAM_UNAVAILABLE"
        : "PROVIDER_REQUEST_REJECTED",
      retryAfterMs: retryAfterMs(response),
    };
  }

  const payload = await json(response);
  const transcript = transcriptFrom(provider.providerId, payload);
  if (!transcript) return { ok: false, status: 422, errorCode: "AUDIO_TRANSCRIPTION_EMPTY" };
  return { ok: true, status: response.status, value: transcript };
}

export async function transcribeWithProviderFailover(
  configs: SarahSTTProviderConfig[],
  audioBytes: Uint8Array,
  mimeType: string,
  prompt: string,
  options: { timeoutMs?: number; onAttempt?: (providerId: string, status: number | null, durationMs: number) => void } = {},
): Promise<{ ok: true; providerId: string; transcript: string } | {
  ok: false; errorCode: string; attempts: Array<{ providerId: string; status: number | null; failureClass: string | null; durationMs: number }>;
}> {
  const byId = new Map(configs.map((item) => [item.providerId, item]));
  const chain = [...configs]
    .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100)
      || providerOrder.indexOf(a.providerId) - providerOrder.indexOf(b.providerId))
    .map((item) => item.providerId)
    .slice(0, 2);
  if (!chain.length) return { ok: false, errorCode: "NO_STT_PROVIDER_CONFIGURED", attempts: [] };

  const result = await executeProviderChain<string>(
    chain,
    async (providerId, signal) => {
      const config = byId.get(providerId as SarahSTTProviderConfig["providerId"]);
      if (!config) return { ok: false, status: 400, errorCode: "PROVIDER_NOT_CONFIGURED" };
      return requestTranscript(config, audioBytes, mimeType, prompt, signal);
    },
    {
      timeoutMs: options.timeoutMs ?? 18000,
      healthScope: "stt",
      onAttempt: (summary) => options.onAttempt?.(summary.providerId, summary.status, summary.durationMs),
    },
  );
  if (result.ok) return { ok: true, providerId: result.providerId, transcript: result.value };
  return { ok: false, errorCode: result.errorCode, attempts: result.attempts };
}
