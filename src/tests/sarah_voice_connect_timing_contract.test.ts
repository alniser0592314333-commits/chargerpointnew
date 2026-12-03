import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const voiceCall = readFileSync("src/components/pages/SarahVoiceCall.tsx", "utf8");
const voiceEdge = readFileSync("supabase/functions/sarah-ai-voice/index.ts", "utf8");
const voiceService = readFileSync("src/services/ai/sarahVoiceService.ts", "utf8");

describe("Sarah first live-voice response timing diagnostics", () => {
  it("separates audio context, live token, websocket, and microphone setup time", () => {
    expect(voiceCall).toContain('"audio_context_ready"');
    expect(voiceCall).toContain('"live_token_ready"');
    expect(voiceCall).toContain('"live_socket_open"');
    expect(voiceCall).toContain('"microphone_ready"');
    expect(voiceCall).toContain('"connect_failed"');
  });

  it("measures the first transcription response from the first audio frame", () => {
    expect(voiceCall).toContain('"first_audio_frame_sent"');
    expect(voiceCall).toContain('"first_transcription_received"');
    expect(voiceCall).toContain("performance.now() - firstAudioSentAtRef.current");
  });

  it("loads independent live-token provider settings concurrently and times the provider call", () => {
    const liveToken = voiceEdge.slice(voiceEdge.indexOf('if (action === "live_token")'));
    expect(liveToken).toContain("await Promise.all([");
    expect(liveToken).toContain('logVoiceTiming("provider_config"');
    expect(liveToken).toContain('logVoiceTiming("live_token_provider_response"');
    expect(liveToken).toContain('logVoiceTiming("live_token_response_parsed"');
    expect(liveToken).not.toContain('logVoiceTiming("live_token_created", undefined, { token: tokenData.name');
  });
});


describe("Sarah Live token prewarming", () => {
  const edgeSource = readFileSync("supabase/functions/sarah-ai-voice/index.ts", "utf8");
  const serviceSource = readFileSync("src/services/ai/sarahVoiceService.ts", "utf8");
  it("mints a constrained one-use token during authenticated page preflight", () => {
    const preflight = edgeSource.slice(edgeSource.indexOf('if (action === "preflight")'), edgeSource.indexOf('if (action === "transcribe")'));
    expect(preflight).toContain("v1beta/auth_tokens");
    expect(preflight).toContain("uses: 1");
    expect(preflight).toContain("models/gemini-3.5-transcribe-live");
    expect(preflight).toContain("liveToken: tokenData.name");
  });
  it("keeps the token in memory and consumes it once before falling back to fresh provisioning", () => {
    expect(serviceSource).toContain("const preparedLiveTokens = new Map");
    expect(serviceSource).toContain("preparedLiveTokens.delete(expectedAuthUserId)");
    expect(serviceSource).toContain("prefetched_reused");
    expect(serviceSource).not.toContain("localStorage.setItem");
  });
});
