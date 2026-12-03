import { resetProviderHealthForTests } from "./providerFailover.ts";
import { synthesizeWithProviderFailover } from "./ttsProviderRouter.ts";

Deno.test("TTS failover moves from ElevenLabs rate limit to Deepgram audio", async () => {
  resetProviderHealthForTests();
  const originalFetch = globalThis.fetch;
  const visited: string[] = [];
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = String(input);
    visited.push(url);
    if (url.includes("elevenlabs.io")) return new Response("rate limited", { status: 429 });
    return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
  };
  try {
    const result = await synthesizeWithProviderFailover([
      { providerId: "elevenlabs", modelId: "eleven_multilingual_v2", apiKey: "eleven-secret", priority: 10, extraConfig: { voiceId: "voice_123" } },
      { providerId: "deepgram", modelId: "aura-2-thalia-en", apiKey: "deepgram-secret", priority: 20 },
    ], "مرحبا");
    if (!result.ok || result.providerId !== "deepgram" || result.audioBytes.length !== 3) {
      throw new Error("Expected Deepgram audio after ElevenLabs rate limit");
    }
    if (visited.length !== 2) throw new Error("Expected exactly one request per TTS provider");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("TTS failover stops on rejected input without replaying it", async () => {
  resetProviderHealthForTests();
  const originalFetch = globalThis.fetch;
  const visited: string[] = [];
  globalThis.fetch = async (input: RequestInfo | URL) => {
    visited.push(String(input));
    return new Response("bad text", { status: 400 });
  };
  try {
    const result = await synthesizeWithProviderFailover([
      { providerId: "elevenlabs", modelId: "eleven_multilingual_v2", apiKey: "eleven-secret", priority: 10, extraConfig: { voiceId: "voice_123" } },
      { providerId: "deepgram", modelId: "aura-2-thalia-en", apiKey: "deepgram-secret", priority: 20 },
    ], "مرحبا");
    if (result.ok || visited.length !== 1) throw new Error("Rejected TTS request must not be replayed");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
