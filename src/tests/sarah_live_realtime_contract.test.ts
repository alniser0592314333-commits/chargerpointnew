import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("Sarah Live isolated real-time channel", () => {
  it("stores a dedicated provider key in Vault and never returns the master key", () => {
    const migration = read("../../supabase/migrations/20261230103000_sarah_live_dedicated_provider.sql");
    const settings = read("../../supabase/functions/sarah-live-settings/index.ts");
    expect(migration).toContain("vault.create_secret");
    expect(migration).toContain("vault.update_secret");
    expect(migration).toContain("sarah_live_get_provider_secret");
    expect(migration).toContain("REVOKE ALL ON TABLE public.sarah_live_provider_config");
    expect(settings).toContain("sarah_live_save_provider_config");
    expect(settings).not.toContain("return respond(200, { ok: true, apiKey");
  });

  it("mints a non-persistent Live interaction and a scoped short-lived token", () => {
    const endpoint = read("../../supabase/functions/sarah-live-session/index.ts");
    expect(endpoint).toContain('store: false');
    expect(endpoint).toContain("/v1beta/interactions");
    expect(endpoint).toContain("/auth_tokens");
    expect(endpoint).toContain("SARAH_LIVE_PROVIDER_NOT_ENABLED");
    expect(endpoint).toContain("replace(/^Bearer\\s+/i");
    expect(endpoint).not.toContain("replace(/^Bearer\\\\s+/i");
    expect(endpoint).not.toContain("console.log(config.api_key");
  });

  it("uses direct WebRTC audio and explicit screen-frame sharing instead of recorded audio uploads", () => {
    const service = read("../services/ai/sarahLiveRealtimeService.ts");
    expect(service).toContain("InteractionWebRTCTransport");
    expect(service).toContain('output.transcript.start');
    expect(service).toContain('event.source === "user"');
    expect(service).toContain("transcript_id");
    expect(service).not.toContain('input.transcript.delta');
    expect(service).toContain("getUserMedia");
    expect(service.indexOf("requestMicrophonePermission")).toBeLessThan(service.indexOf("fetch(SESSION_URL"));
    expect(service).toContain("input.video.append");
    expect(service).toContain("startScreenVision");
    expect(service).toContain("await this.stop();");
    expect(service).toContain("A stream that ends without a terminal event");
    expect(service).not.toContain("sarahVoiceService.upload");
    expect(service).not.toContain("sarahVoiceService.transcribe");
  });

  it("keeps Sarah Live separate from the legacy Sarah voice pipeline", () => {
    const component = read("../components/settings/SarahLiveSettingsCard.tsx");
    const floating = read("../components/shell/SarahLiveFloatingAssistant.tsx");
    const realtime = read("../services/ai/sarahLiveRealtimeService.ts");
    expect(floating).toContain("startAttemptRef");
    expect(floating).toContain("await connection.stop()");
    expect(floating).toContain('if (next === "disconnected")');
    expect(floating).toContain("setScreenVisionOn(false)");
    expect(component).toContain("sarahLiveSettingsService");
    expect(component).toContain("Sarah Live");
    expect(realtime).not.toContain("SarahVoiceCall");
    expect(realtime).not.toContain("onSendTranscript");
    expect(realtime).toContain('from "@google/genai-live"');
    const legacyVoice = read("../components/pages/SarahVoiceCall.tsx");
    expect(legacyVoice).toContain('from "@google/genai"');
  });

  it("requires selected scope and verifies the expected screen state before UI actions", () => {
    const executor = read("../services/sarahLiveExecutor.ts");
    const android = read("../../scripts/android/SarahLiveAccessibilityService.java");
    const serviceXml = read("../../scripts/android/sarah_live_accessibility_service.xml");
    expect(executor).toContain("authorizeSarahExecutionTarget");
    expect(executor).toContain("assertExpectedState(after, step.expected, fingerprint(before))");
    expect(executor).toContain("POSTCONDITION_SCREEN_UNCHANGED");
    expect(serviceXml).toContain("android:canTakeScreenshot");
    expect(android).toContain("isPackageAllowed(activePackage)");
    expect(android).toContain("node.isPassword()");
  });
});
