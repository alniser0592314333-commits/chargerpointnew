import { resetProviderHealthForTests } from "./providerFailover.ts";
import { transcribeWithProviderFailover } from "./sttProviderRouter.ts";

Deno.test("STT failover moves from Groq quota exhaustion to Deepgram", async () => {
  resetProviderHealthForTests();
  const originalFetch = globalThis.fetch;
  const visited: string[] = [];
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = String(input);
    visited.push(url);
    if (url.includes("groq.com")) return new Response(JSON.stringify({ error: { message: "quota" } }), { status: 429, headers: { "retry-after": "1" } });
    if (url.includes("deepgram.com")) return new Response(JSON.stringify({
      results: { channels: [{ alternatives: [{ transcript: "أضف طلب باسم مؤيد" }] }] },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
    throw new Error("Unexpected provider request");
  };
  try {
    const result = await transcribeWithProviderFailover([
      { providerId: "groq", modelId: "whisper-large-v3-turbo", apiKey: "groq-secret" },
      { providerId: "deepgram", modelId: "nova-3", apiKey: "deepgram-secret" },
    ], new Uint8Array([1, 2, 3]), "audio/webm", "Palestinian Arabic");
    if (!result.ok || result.providerId !== "deepgram" || result.transcript !== "أضف طلب باسم مؤيد") {
      throw new Error("Expected the Deepgram transcript after Groq quota failover");
    }
    if (visited.length !== 2) throw new Error("Expected exactly one attempt per provider");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("STT failover stops on malformed audio instead of retrying other providers", async () => {
  resetProviderHealthForTests();
  const originalFetch = globalThis.fetch;
  const visited: string[] = [];
  globalThis.fetch = async (input: RequestInfo | URL) => {
    visited.push(String(input));
    return new Response(JSON.stringify({ error: { message: "invalid audio" } }), { status: 400 });
  };
  try {
    const result = await transcribeWithProviderFailover([
      { providerId: "groq", modelId: "whisper-large-v3-turbo", apiKey: "groq-secret" },
      { providerId: "deepgram", modelId: "nova-3", apiKey: "deepgram-secret" },
    ], new Uint8Array([1, 2, 3]), "audio/webm", "prompt");
    if (result.ok || visited.length !== 1) throw new Error("Malformed audio must not be replayed to fallback providers");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
