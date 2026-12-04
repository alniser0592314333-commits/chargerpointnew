import { executeProviderChain, type ProviderHttpResult } from "./providerFailover.ts";
import { readBoundedResponseBody } from "../http/requestBodyLimit.ts";

export type SarahTTSProviderConfig = {
  providerId: "deepgram" | "elevenlabs" | "openai";
  modelId: string;
  apiKey: string;
  priority?: number;
  extraConfig?: Record<string, unknown>;
};

const providerOrder: SarahTTSProviderConfig["providerId"][] = ["elevenlabs", "deepgram", "openai"];

export async function synthesizeWithProviderFailover(
  configs: SarahTTSProviderConfig[],
  text: string,
  options: { timeoutMs?: number; maxProviders?: number; onAttempt?: (providerId: string, status: number | null, durationMs: number) => void } = {},
): Promise<{ ok: true; providerId: string; audioBytes: Uint8Array; mimeType: string } | {
  ok: false; errorCode: string; attempts: Array<{ providerId: string; status: number | null; failureClass: string | null; durationMs: number }>;
}> {
  const sorted = [...configs]
    .filter((item) => item.apiKey && item.modelId)
    .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100)
      || providerOrder.indexOf(a.providerId) - providerOrder.indexOf(b.providerId))
    .slice(0, Math.max(1, Math.min(options.maxProviders ?? 2, 2)));
  const byId = new Map(sorted.map((item) => [item.providerId, item]));
  const chain = sorted.map((item) => item.providerId);
  if (!chain.length) return { ok: false, errorCode: "NO_TTS_PROVIDER_CONFIGURED", attempts: [] };

  const result = await executeProviderChain<{ audioBytes: Uint8Array; mimeType: string }>(
    chain,
    async (providerId, signal): Promise<ProviderHttpResult<{ audioBytes: Uint8Array; mimeType: string }>> => {
      const provider = byId.get(providerId as SarahTTSProviderConfig["providerId"]);
      if (!provider) return { ok: false, status: 400, errorCode: "PROVIDER_NOT_CONFIGURED" };
      let response: Response;
      if (provider.providerId === "elevenlabs") {
        const voiceId = typeof provider.extraConfig?.voiceId === "string" ? provider.extraConfig.voiceId : "";
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(voiceId)) {
          return { ok: false, status: 400, errorCode: "ELEVENLABS_VOICE_ID_REQUIRED" };
        }
        const url = new URL(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`);
        url.searchParams.set("output_format", "mp3_44100_128");
        response = await fetch(url, {
          method: "POST",
          headers: { "xi-api-key": provider.apiKey, "Content-Type": "application/json", Accept: "audio/mpeg" },
          body: JSON.stringify({ text, model_id: provider.modelId }),
          signal,
        });
      } else if (provider.providerId === "deepgram") {
        const url = new URL("https://api.deepgram.com/v1/speak");
        url.searchParams.set("model", provider.modelId);
        response = await fetch(url, {
          method: "POST",
          headers: { Authorization: `Token ${provider.apiKey}`, "Content-Type": "application/json", Accept: "audio/mpeg" },
          body: JSON.stringify({ text }),
          signal,
        });
      } else {
        const voice = typeof provider.extraConfig?.voice === "string" ? provider.extraConfig.voice : "alloy";
        response = await fetch("https://api.openai.com/v1/audio/speech", {
          method: "POST",
          headers: { Authorization: `Bearer ${provider.apiKey}`, "Content-Type": "application/json", Accept: "audio/mpeg" },
          body: JSON.stringify({
            model: provider.modelId,
            voice,
            input: text,
            response_format: "mp3",
            ...(provider.modelId === "gpt-4o-mini-tts" ? {
              instructions: "Speak naturally in Arabic, with a warm, clear feminine voice. Preserve the supplied wording, names, and numbers exactly. Use a conversational Palestinian Arabic cadence where supported.",
            } : {}),
          }),
          signal,
        });
      }

      if (!response.ok) {
        const status = response.status;
        const retryAfter = Number(response.headers.get("retry-after"));
        await response.body?.cancel().catch(() => undefined);
        return {
          ok: false,
          status,
          errorCode: status === 429 ? "PROVIDER_QUOTA_OR_RATE_LIMIT"
            : status === 401 || status === 403 ? "PROVIDER_CREDENTIAL_REJECTED"
            : status >= 500 ? "PROVIDER_UPSTREAM_UNAVAILABLE"
            : "PROVIDER_REQUEST_REJECTED",
          retryAfterMs: Number.isFinite(retryAfter) && retryAfter >= 0 ? Math.min(retryAfter * 1000, 15 * 60_000) : undefined,
        };
      }
      const bytes = await readBoundedResponseBody(response, 8 * 1024 * 1024);
      if (!bytes || bytes.length === 0) return { ok: false, status: 502, errorCode: "SPEECH_AUDIO_EMPTY" };
      return {
        ok: true,
        status: response.status,
        value: { audioBytes: bytes, mimeType: response.headers.get("content-type")?.split(";")[0] || "audio/mpeg" },
      };
    },
    {
      timeoutMs: options.timeoutMs ?? 18000,
      healthScope: "tts",
      onAttempt: (summary) => options.onAttempt?.(summary.providerId, summary.status, summary.durationMs),
    },
  );
  if (result.ok) return { ok: true, providerId: result.providerId, ...result.value };
  return { ok: false, errorCode: result.errorCode, attempts: result.attempts };
}
