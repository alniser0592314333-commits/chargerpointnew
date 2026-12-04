import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migration = readFileSync("supabase/migrations/20261201160000_sarah_voice_messages.sql", "utf8");
const voiceFunction = readFileSync("supabase/functions/sarah-ai-voice/index.ts", "utf8");
const voiceService = readFileSync("src/services/ai/sarahVoiceService.ts", "utf8");
const archiveService = readFileSync("src/services/ai/sarahConversationArchiveService.ts", "utf8");
const store = readFileSync("src/application/ai/sarahConversationStore.ts", "utf8");
const page = readFileSync("src/components/pages/SarahChatPage.tsx", "utf8");
const liveCall = readFileSync("src/components/pages/SarahVoiceCall.tsx", "utf8");
const queue = readFileSync("src/application/ai/sarahInputQueue.ts", "utf8");

describe("Sarah voice messages", () => {
  it("keeps audio bytes in a private, owner-scoped Storage bucket rather than Postgres", () => {
    expect(migration).toContain("'sarah-voice-messages'");
    expect(migration).toContain("public = false");
    expect(migration).toContain("8388608");
    expect(migration).toContain("public.sarah_voice_storage_allowed()");
    expect(migration).toContain("(storage.foldername(name))[1] = auth.uid()::text");
    expect(migration).toContain("and public.sarah_voice_storage_allowed()");
    expect(migration).toContain("audio_object_path");
    expect(migration).toContain("audio_duration_ms");
    expect(migration).toContain("message_type");
    expect(migration).toContain("v_audio_object_path !~*");
    expect(migration).toContain("auth.uid()::text || '/[0-9]{4}-[0-9]{2}-[0-9]{2}/'");
  });

  it("only transcribes audio after checking the live Sarah permission and authenticated owner", () => {
    expect(voiceFunction).toContain("sarah_ai_get_chat_access_context");
    expect(voiceFunction).toContain('permissions.includes("ai:use")');
    expect(voiceFunction).toContain("admin.storage.from(BUCKET).download(path)");
    expect(voiceFunction).toContain("gemini-3.8-flash:generateContent");
    expect(voiceFunction).toContain("حافظ على اللهجة ولا تحوّلها إلى فصحى");
    expect(voiceFunction).toContain("لا تلخّص ولا تشرح");
    expect(voiceFunction).toContain("gemini-3.1-flash-live-preview");
    expect(voiceFunction).toContain('responseModalities: ["AUDIO"]');
    expect(voiceFunction).toContain("outputAudioTranscription: {}");
    expect(voiceFunction).toContain("gemini-3.8-flash-tts");
    expect(voiceFunction).toContain('speechMetadata:');
    expect(voiceFunction).toContain('voiceConfig: { voice: "Sulafat" }');
    expect(voiceFunction).toContain("Palestinian Arabic");
    expect(voiceFunction).toContain("Gazan dialect");
    expect(voiceFunction).not.toContain("prebuiltVoiceConfig");
    expect(voiceFunction).not.toContain('.join("\\\\n")');
    expect(voiceService).toContain(': "audio/wav"');
    expect(voiceFunction).toContain('action === "speak"');
    expect(voiceFunction).toContain('responseModalities: ["AUDIO"]');
    expect(voiceFunction).not.toContain("customVocabulary");
    expect(voiceFunction).not.toContain("languageCodes: []");
    expect(voiceFunction).toContain("v1alpha/auth_tokens");
    expect(voiceFunction).not.toContain("v1beta/auth_tokens");
    expect(voiceFunction).not.toContain("console.log(providerSecret");
  });

  it("uploads and downloads audio using the authenticated user's JWT only", () => {
    expect(voiceService).toContain("getFreshSupabaseAuthToken");
    expect(voiceService).toContain("getStoredSupabaseAuthSession");
    expect(voiceService).toContain("Authorization: `Bearer ${token}`");
    expect(voiceService).toContain("/storage/v1/object/authenticated/");
    expect(voiceService).toContain("MAX_AUDIO_BYTES = 8 * 1024 * 1024");
    expect(voiceService).toContain("AUDIO_DURATION_LIMIT");
    expect(voiceService).not.toContain("service_role");
  });

  it("archives only voice metadata and removes stored audio when the conversation is cleared", () => {
    expect(archiveService).toContain("sarah_conversation_list_audio_paths");
    expect(archiveService).toContain("audioObjectPath");
    expect(store).toContain("sarahVoiceService.remove(accountId, audioPaths)");
    expect(store).toContain("messageType: message.messageType || \"text\"");
  });

  it("records with an in-composer waveform and places the transcript in the editable composer", () => {
    expect(page).toContain("navigator.mediaDevices.getUserMedia");
    expect(page).toContain("new MediaRecorder");
    expect(page).toContain("sendAudioMessage");
    expect(page).toContain("sarahVoiceService.transcribe");
    expect(page).toContain("waveformBars.map");
    expect(page).toContain("sendAfterRecordingRef.current = true");
    expect(page).toContain("إلغاء التسجيل وحذفه");
    expect(page).toContain("إيقاف التسجيل وتحويله إلى نص");
    expect(page).toContain("setText((current) => current.trim()");
    expect(page).toContain("const combined = text.trim() ?");
    expect(page).toContain("await send(combined, undefined, undefined, true)");
    expect(page).not.toContain("audioPreviewUrl");
    expect(page).not.toContain("await send(transcript, {");
    expect(page).toContain("SarahAudioPlayer");
    expect(page).toContain("audioObjectPath");
    expect(page).toContain("audioDurationMs");
    expect(page).toContain("لا ترسل رمز BIN داخل المحادثة");
    expect(page).toContain("<SarahVoiceCall");
    expect(page).toContain("onSendTranscript");
    expect(liveCall).toContain("sendRealtimeInput({ audio })");
    expect(liveCall).toContain('mimeType: "audio/pcm;rate=16000"');
    expect(liveCall).toContain("inputTranscription");
    expect(liveCall).not.toContain("turnComplete) {");
    expect(liveCall).not.toContain("sarahVoiceService.speak");
    expect(liveCall).toContain("responseModalities: [Modality.AUDIO]");
    expect(liveCall).toContain("enqueueNativeAudio");
    expect(queue).toContain("audioObjectPath?: string");
    expect(queue).toContain("audioDurationMs?: number");
  });
});
