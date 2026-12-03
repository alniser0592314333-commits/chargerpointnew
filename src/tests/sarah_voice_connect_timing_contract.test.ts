import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const voiceCall = readFileSync("src/components/pages/SarahVoiceCall.tsx", "utf8");
const voiceEdge = readFileSync("supabase/functions/sarah-ai-voice/index.ts", "utf8");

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
  it("warms the authenticated voice transcription provider before recording is enabled", () => {
    const warmup = voiceEdge.slice(voiceEdge.indexOf('if (action === "warmup")'), voiceEdge.indexOf('if (action === "transcribe")'));
    expect(voiceEdge).toContain('"live_token", "warmup"');
    const beforeWarmup = voiceEdge.slice(0, voiceEdge.indexOf('if (action === "warmup")'));
    expect(beforeWarmup).toContain('caller.rpc("sarah_ai_get_chat_access_context"');
    expect(warmup).toContain('admin.rpc("sarah_ai_get_runtime_config")');
    expect(warmup).toContain('admin.rpc("sarah_ai_get_provider_secret")');
    expect(warmup).toContain("gemini-3.8-flash:generateContent");
    expect(warmup).toContain("maxOutputTokens: 1");
    expect(warmup).toContain("ready: true");
    const voiceService = readFileSync("src/services/ai/sarahVoiceService.ts", "utf8");
    expect(voiceService).toContain('action: "warmup"');
    expect(voiceService).toContain("SARAH_TIMING_VOICE_PROVIDER_WARMUP");
  });

});