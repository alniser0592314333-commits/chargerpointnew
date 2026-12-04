import { executeProviderChain, type ProviderHttpResult } from "./providerFailover.ts";
import { toOpenAICompatiblePayload, fromOpenAICompatibleResponse } from "./openAICompatibleBridge.ts";
import { readBoundedResponseBody } from "../http/requestBodyLimit.ts";

export type SarahLLMProviderConfig = {
  providerId: "groq" | "openai";
  modelId: string;
  apiKey: string;
  priority?: number;
  generationConfig?: { temperature?: number; maxOutputTokens?: number };
};

const providerOrder: SarahLLMProviderConfig["providerId"][] = ["groq", "openai"];
const retryAfterMs = (response: Response): number | undefined => {
  const raw = response.headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, 15 * 60_000) : undefined;
};

export async function callLLMProviderFailover(
  configs: SarahLLMProviderConfig[],
  geminiPayload: Record<string, unknown>,
  options: {
    timeoutMs?: number;
    maxProviders?: number;
    onAttempt?: (providerId: string, status: number | null, durationMs: number) => void;
  } = {},
): Promise<{ ok: true; providerId: string; modelId: string; response: Response } | {
  ok: false; errorCode: string; attempts: Array<{ providerId: string; status: number | null; failureClass: string | null; durationMs: number }>;
}> {
  const sorted = [...configs]
    .filter((item) => item.apiKey && item.modelId)
    .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100)
      || providerOrder.indexOf(a.providerId) - providerOrder.indexOf(b.providerId))
    .slice(0, Math.max(1, Math.min(options.maxProviders ?? 2, 2)));
  const byId = new Map(sorted.map((item) => [item.providerId, item]));
  const chain = sorted.map((item) => item.providerId);
  if (!chain.length) return { ok: false, errorCode: "NO_LLM_PROVIDER_CONFIGURED", attempts: [] };

  const result = await executeProviderChain<Response>(
    chain,
    async (providerId, signal): Promise<ProviderHttpResult<Response>> => {
      const provider = byId.get(providerId as SarahLLMProviderConfig["providerId"]);
      if (!provider) return { ok: false, status: 400, errorCode: "PROVIDER_NOT_CONFIGURED" };
      const endpoint = provider.providerId === "groq"
        ? "https://api.groq.com/openai/v1/chat/completions"
        : "https://api.openai.com/v1/chat/completions";
      const payload = toOpenAICompatiblePayload(geminiPayload, provider.modelId);
      if (provider.generationConfig?.temperature !== undefined) payload.temperature = provider.generationConfig.temperature;
      if (provider.generationConfig?.maxOutputTokens !== undefined) payload.max_tokens = provider.generationConfig.maxOutputTokens;

      const response = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${provider.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal,
      });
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
      const bytes = await readBoundedResponseBody(response, 128 * 1024);
      if (!bytes) return { ok: false, status: 502, errorCode: "PROVIDER_RESPONSE_TOO_LARGE" };
      let parsed: unknown;
      try { parsed = JSON.parse(new TextDecoder().decode(bytes)); }
      catch { return { ok: false, status: 502, errorCode: "PROVIDER_RESPONSE_INVALID" }; }
      const normalized = fromOpenAICompatibleResponse(parsed);
      if (!normalized) return { ok: false, status: 502, errorCode: "PROVIDER_RESPONSE_INVALID" };
      return {
        ok: true,
        status: 200,
        value: new Response(JSON.stringify(normalized), {
          status: 200,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        }),
      };
    },
    {
      timeoutMs: options.timeoutMs ?? 18000,
      healthScope: "llm",
      onAttempt: (summary) => options.onAttempt?.(summary.providerId, summary.status, summary.durationMs),
    },
  );
  if (result.ok) {
    const selected = byId.get(result.providerId as SarahLLMProviderConfig["providerId"]);
    return { ok: true, providerId: result.providerId, modelId: selected?.modelId || "", response: result.value };
  }
  return { ok: false, errorCode: result.errorCode, attempts: result.attempts };
}
