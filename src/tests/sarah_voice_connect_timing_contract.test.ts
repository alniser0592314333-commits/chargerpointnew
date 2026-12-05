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
    expect(preflight).toContain("v1alpha/auth_tokens");
    expect(preflight).not.toContain("v1beta/auth_tokens");
    expect(preflight).toContain("uses: 1");
    expect(preflight).toContain("models/gemini-3.1-flash-live-preview");
    expect(preflight).toContain("liveToken: tokenData.name");
  });
  it("keeps the token in memory and consumes it once before falling back to fresh provisioning", () => {
    expect(serviceSource).toContain("const preparedLiveTokens = new Map");
    expect(serviceSource).toContain("preparedLiveTokens.delete(expectedAuthUserId)");
    expect(serviceSource).toContain("prefetched_reused");
    expect(serviceSource).not.toContain("localStorage.setItem");
  });
});


describe("Sarah Live WebSocket diagnostics", () => {
  it("distinguishes abnormal WebSocket closure from a confirmed internet outage", () => {
    const diagnostics = readFileSync("src/services/ai/sarahVoiceDiagnostics.ts", "utf8");
    expect(diagnostics).toContain("VOICE_WEBSOCKET_HANDSHAKE_FAILED");
    expect(diagnostics).toContain("closeCode === 1006");
    expect(diagnostics).toContain("does not necessarily mean the internet is down");
  });
  it("records sanitized WebSocket error and close details without logging credentials", () => {
    const callSource = readFileSync("src/components/pages/SarahVoiceCall.tsx", "utf8");
    expect(callSource).toContain("live_socket_error");
    expect(callSource).toContain("live_socket_closed");
    expect(callSource).toContain("diagnostic.detail");
  });
});


describe("Sarah voice startup preflight reuse", () => {
  it("does not repeat provider preflight after the chat page already prepared the session", () => {
    const callSource = readFileSync("src/components/pages/SarahVoiceCall.tsx", "utf8");
    expect(callSource).toContain("await onPrepareSession?.()");
    expect(readFileSync("src/components/pages/SarahChatPage.tsx", "utf8")).toContain("onPrepareSession={() => voicePreparationRef.current || Promise.resolve()}");
    expect(callSource).not.toContain("sarahVoiceService.prepareSession");
    const pageSource = readFileSync("src/components/pages/SarahChatPage.tsx", "utf8");
    expect(pageSource).toContain("chatPreparationRef.current?.catch(() => undefined)");
    expect(pageSource).toContain("onPrepareSession={() => voicePreparationRef.current || Promise.resolve()}");
    expect(pageSource).not.toContain("sessionPreparationRef");
    expect(callSource).toContain("requestLiveToken(accountId)");
    const serviceSource = readFileSync("src/services/ai/sarahVoiceService.ts", "utf8");
    expect(serviceSource).toContain("prefetched_reused");
    expect(serviceSource).toContain("prefetch_expired_or_missing");
  });
});

describe("Sarah ephemeral Live API version compatibility", () => {
  it("uses v1alpha for both token creation and the constrained WebSocket client", () => {
    expect(voiceEdge).toContain("https://generativelanguage.googleapis.com/v1alpha/auth_tokens");
    expect(voiceEdge).not.toContain("https://generativelanguage.googleapis.com/v1beta/auth_tokens");
    expect(voiceCall).toContain('httpOptions: { apiVersion: "v1alpha" }');
  });
});


describe("Sarah native audio Live conversation contract", () => {
  it("uses one native audio session with both input and output transcription", () => {
    expect(voiceCall).toContain("responseModalities: [Modality.AUDIO]");
    expect(voiceCall).toContain("inputAudioTranscription: { languageCodes: [\"ar\"] }");
    expect(voiceCall).toContain("outputAudioTranscription: {}");
    expect(voiceCall).toContain('voiceName: "Aoede"');
    expect(voiceCall).toContain('languageCode: "ar"');
    expect(voiceCall).toContain("audioStreamEnd: true");
    expect(voiceCall).toContain('"first_output_audio_received"');
    expect(voiceCall).toContain("enqueueNativeAudio");
    expect(voiceCall).toContain("playbackGenerationRef.current += 1");
    expect(voiceCall).toContain("generation !== playbackGenerationRef.current");
    expect(voiceCall).toContain("playbackCursorRef.current = startAt + buffer.duration");
    expect(voiceCall).toContain("source.start(startAt)");
    expect(voiceCall).toContain("playbackSourcesRef.current.add(source)");
    expect(voiceCall).not.toContain("await new Promise<void>((resolve) =>");
    expect(voiceEdge).toContain('responseModalities: ["AUDIO"]');
    expect(voiceEdge).toContain("outputAudioTranscription: {}");
    expect(voiceEdge).toContain("gemini-3.1-flash-live-preview");
    const liveTokenConfig = voiceEdge.slice(voiceEdge.indexOf('if (action === "live_token")'));
    expect(liveTokenConfig).not.toContain('responseModalities: ["TEXT"]');
  });

  it("routes only explicit system actions through the existing Sarah execution path", () => {
    expect(voiceEdge).toContain('name: "sarah_execute_request"');
    expect(voiceEdge).toContain('behavior: "BLOCKING"');
    expect(voiceCall).toContain("behavior: Behavior.BLOCKING");
    expect(voiceCall).toContain('name !== "sarah_execute_request"');
    expect(voiceCall).toContain("onSendTranscript(args.request.trim()");
    expect(voiceCall).toContain("No confirmed result was returned");
    expect(voiceCall).not.toContain("sarahVoiceService.speak");
  });

  it("archives normal live speech turns and avoids duplicating tool-backed turns", () => {
    const page = readFileSync("src/components/pages/SarahChatPage.tsx", "utf8");
    expect(page).toContain("const persistLiveTurn = async");
    expect(page).toContain("sarahConversationStore.saveDaily");
    expect(page).toContain("onLiveTurnCompleted={persistLiveTurn}");
    expect(voiceCall).toContain("if (!toolHandledTurnRef.current && (userText || assistantText))");
  });
});


describe("Sarah Live session resumption safety", () => {
  it("stores only resumable server checkpoints and resumes the existing session", () => {
    expect(voiceCall).toContain("payload.sessionResumptionUpdate || payload.session_resumption_update");
    expect(voiceCall).toContain("resumptionUpdate.resumable === true && newHandle");
    expect(voiceCall).toContain("resumptionHandleRef.current = newHandle");
    expect(voiceCall).toContain("connectSession(handle)");
    expect(voiceCall).toContain("const previousSession = sessionRef.current");
    expect(voiceCall).toContain("previousSession.close()");
    expect(voiceCall).toContain("setReconnectNotice(\"رجع الاتصال. إذا انقطع آخر كلامك أثناء الانقطاع، كرر آخر جملة.\")");
    expect(voiceCall).toContain('role="status"');
    expect(voiceCall).toContain("sessionResumption: handle ? { handle, transparent: false } : { transparent: false }");
    expect(voiceEdge).toContain("sessionResumption: { transparent: false }");
    expect(voiceEdge).not.toContain("sessionResumption: { transparent: true }");
    expect(voiceEdge).toContain("uses: 1");
    expect(voiceCall).toContain("ai.live.connect({");
    expect(voiceCall).not.toContain("session.resumeSession");
    expect(voiceCall).toContain('resumeLiveSession("socket_closed")');
    expect(voiceCall).toContain('resumeLiveSession("go_away")');
    expect(voiceCall).toContain("if (resumptionHandleRef.current === handle) resumptionHandleRef.current = null");
  });

  it("never resumes while a secure business action is still in flight", () => {
    expect(voiceCall).toContain("|| toolInFlightRef.current) return false");
    expect(voiceCall).toContain("if (resumptionHandleRef.current && !toolInFlightRef.current)");
    expect(voiceCall).toContain("live_session_resume_failed");
    expect(voiceCall).toContain("live_session_checkpoint_unavailable");
    expect(voiceCall).toContain("if (shouldRestoreMicrophone) releaseMicrophone()");
    expect(voiceCall).toContain('if (reason === "go_away" && sessionRef.current)');
    expect(voiceCall).toContain("expiringSession.close()");
    expect(voiceCall).toContain("if (shouldRestoreMicrophone) await attachMicrophone()");
    expect(voiceCall).toContain("await stopCall();\n        setVoiceFailure(resumeError)");
  });
});
