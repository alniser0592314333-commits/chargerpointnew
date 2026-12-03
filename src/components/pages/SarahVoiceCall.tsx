import React, { useEffect, useRef, useState } from "react";
import { GoogleGenAI, Modality } from "@google/genai";
import { LoaderCircle, Mic, MicOff, PhoneOff, Volume2, X, Square } from "lucide-react";
import { sarahVoiceService } from "../../services/ai/sarahVoiceService";
import { diagnoseSarahVoiceError, sarahVoiceErrorMessage, type SarahVoiceDiagnostic } from "../../services/ai/sarahVoiceDiagnostics";
import { recordSarahDiagnostic } from "../../services/ai/sarahDiagnosticsJournal";

type LiveSession = {
  sendRealtimeInput: (input: { audio: { data: string; mimeType: string } }) => void;
  close: () => void;
};

type Props = {
  accountId: string;
  onSendTranscript: (text: string, onAssistantResponse: (answer: string) => Promise<void>) => Promise<void>;
  onClose: () => void;
  disabled?: boolean;
  onPrepareSession?: () => Promise<void>;
  onVoiceStateChange?: (state: "idle" | "connecting" | "listening" | "thinking" | "speaking" | "error") => void;
};

const pcm16Audio = (samples: Float32Array, sourceRate: number): { data: string; mimeType: string } => {
  const targetRate = 16000;
  const ratio = sourceRate / targetRate;
  const outputLength = Math.max(1, Math.floor(samples.length / ratio));
  const pcm = new Int16Array(outputLength);
  for (let index = 0; index < outputLength; index++) {
    const start = Math.floor(index * ratio);
    const end = Math.min(samples.length, Math.max(start + 1, Math.floor((index + 1) * ratio)));
    let total = 0;
    for (let sampleIndex = start; sampleIndex < end; sampleIndex++) total += samples[sampleIndex] || 0;
    const sample = Math.max(-1, Math.min(1, total / (end - start)));
    pcm[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  const bytes = new Uint8Array(pcm.buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
  }
  return { data: btoa(binary), mimeType: "audio/pcm;rate=16000" };
};

const splitForSpeech = (value: string, maxLength = 1000): string[] => {
  const text = value.trim();
  if (!text) return [];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLength) {
    let split = remaining.lastIndexOf("。", maxLength);
    split = Math.max(split, remaining.lastIndexOf(".", maxLength), remaining.lastIndexOf("؟", maxLength), remaining.lastIndexOf("!", maxLength), remaining.lastIndexOf("\n", maxLength));
    if (split < Math.floor(maxLength * 0.55)) split = remaining.lastIndexOf(" ", maxLength);
    if (split < 1) split = maxLength;
    chunks.push(remaining.slice(0, split + 1).trim());
    remaining = remaining.slice(split + 1).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
};

const SarahVoiceCall: React.FC<Props> = ({ accountId, onSendTranscript, onClose, disabled = false, onPrepareSession, onVoiceStateChange }) => {
  const [connecting, setConnecting] = useState(false);
  const [connected, setConnected] = useState(false);
  const [micEnabled, setMicEnabled] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [error, setError] = useState("");
  const [diagnostic, setDiagnostic] = useState<SarahVoiceDiagnostic | null>(null);
  const setVoiceFailure = (failure: unknown) => {
    const next = diagnoseSarahVoiceError(failure);
    setDiagnostic(next);
    recordSarahDiagnostic("voice-call", next.code, next.detail + (next.closeCode ? ` | closeCode=${next.closeCode}` : ""));
    setError(sarahVoiceErrorMessage(next, document.documentElement.lang === "en"));
  };
  const sessionRef = useRef<LiveSession | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const muteGainRef = useRef<GainNode | null>(null);
  const transcriptRef = useRef("");
  const lastFinalTranscriptRef = useRef("");
  const resumeMicAfterDisabledRef = useRef(false);
  const processingRef = useRef(false);
  const interruptSpeechRef = useRef(false);
  const micEnabledRef = useRef(false);
  const playbackSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const activeRef = useRef(false);
  const firstAudioSentAtRef = useRef<number | null>(null);
  const firstTranscriptLoggedRef = useRef(false);

  const playAnswer = async (answer: string) => {
    const chunks = splitForSpeech(answer);
    if (!chunks.length) return;
    interruptSpeechRef.current = false;
    setSpeaking(true);
    try {
      for (const chunk of chunks) {
        if (!activeRef.current || interruptSpeechRef.current) break;
        const blob = await sarahVoiceService.speak(accountId, chunk);
        if (!activeRef.current || interruptSpeechRef.current) break;
        const context = contextRef.current;
        if (!context) throw new Error("VOICE_PLAYBACK_CONTEXT_UNAVAILABLE");
        if (context.state === "suspended") await context.resume();
        const audioBuffer = await context.decodeAudioData(await blob.arrayBuffer());
        if (!activeRef.current) break;
        const source = context.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(context.destination);
        playbackSourceRef.current = source;
        await new Promise<void>((resolve) => {
          source.onended = () => {
            if (playbackSourceRef.current === source) playbackSourceRef.current = null;
            resolve();
          };
          source.start();
        });
      }
    } finally {
      setSpeaking(false);
    }
  };

  const handleRecognizedTurn = async (value: string) => {
    if (!value || processingRef.current || !activeRef.current) return;
    processingRef.current = true;
    setProcessing(true);
    setTranscript(value);
    try {
      await onSendTranscript(value, async (answer) => {
        try { await playAnswer(answer); }
        catch (playbackError) {
          recordSarahDiagnostic("voice-playback", playbackError instanceof Error ? playbackError.name : "VOICE_PLAYBACK_FAILED");
          setError("وصل رد سارة، لكن تعذر تشغيله صوتياً. يمكنك قراءة الرد المكتوب في المحادثة.");
        }
      });
    } catch (turnError) {
      recordSarahDiagnostic("voice-transcript-submit", turnError instanceof Error ? turnError.name : "VOICE_TURN_FAILED");
      setError("تعذر إرسال الكلام إلى سارة. يمكنك إعادة المحاولة أو إغلاق الاتصال.");
    } finally {
      transcriptRef.current = "";
      lastFinalTranscriptRef.current = "";
      processingRef.current = false;
      if (activeRef.current) {
        setTranscript("");
        setProcessing(false);
      }
    }
  };

  const releaseMicrophone = () => {
    micEnabledRef.current = false;
    setMicEnabled(false);
    if (processorRef.current) {
      processorRef.current.onaudioprocess = null;
      processorRef.current.disconnect();
    }
    sourceRef.current?.disconnect();
    muteGainRef.current?.disconnect();
    processorRef.current = null;
    sourceRef.current = null;
    muteGainRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  };

  const attachMicrophone = async () => {
    if (streamRef.current) return;
    const context = contextRef.current;
    if (!context || context.state === "closed") throw new Error("VOICE_CONTEXT_NOT_READY");
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    try {
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(1024, 1, 1);
      const mute = context.createGain();
      mute.gain.value = 0;
      processor.onaudioprocess = (event) => {
        if (!activeRef.current || !micEnabledRef.current || processingRef.current || !sessionRef.current) return;
        const channel = event.inputBuffer.getChannelData(0);
        const audio = pcm16Audio(channel, context.sampleRate);
        if (firstAudioSentAtRef.current === null) {
          firstAudioSentAtRef.current = performance.now();
          recordSarahDiagnostic("voice-call", "first_audio_frame_sent");
        }
        try { sessionRef.current.sendRealtimeInput({ audio }); }
        catch (streamError) {
          setVoiceFailure(streamError);
          setError("تعذر إرسال الصوت إلى جلسة سارة. افتح التفاصيل الفنية لمعرفة السبب.");
        }
      };
      source.connect(processor);
      processor.connect(mute);
      mute.connect(context.destination);
      streamRef.current = stream;
      sourceRef.current = source;
      processorRef.current = processor;
      muteGainRef.current = mute;
      micEnabledRef.current = true;
      setMicEnabled(true);
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop());
      throw error;
    }
  };

  const startCall = async (forceReconnect = false) => {
    if (connecting || (connected && !forceReconnect)) return;
    setConnecting(true);
    setError("");
    setDiagnostic(null);
    const connectStartedAt = performance.now();
    firstAudioSentAtRef.current = null;
    firstTranscriptLoggedRef.current = false;
    recordSarahDiagnostic("voice-call", "connect_started");
    try {
      // Wait for the shared page-open preflight; do not start a second preflight.
      // If it failed, requestLiveToken safely provisions a fresh token on this explicit action.
      // Microphone permission is still requested only after the user starts the call.
      await onPrepareSession?.().catch(() => undefined);
      await stopCall();
      if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined") {
        throw new Error("VOICE_DEVICE_UNSUPPORTED");
      }
      const audioContextStartedAt = performance.now();
      const context = new AudioContext();
      contextRef.current = context;
      await context.resume();
      recordSarahDiagnostic("voice-call", "audio_context_ready", `durationMs=${Math.round(performance.now() - audioContextStartedAt)}`);
      const tokenStartedAt = performance.now();
      const credentials = await sarahVoiceService.requestLiveToken(accountId);
      recordSarahDiagnostic("voice-call", "live_token_ready", `durationMs=${Math.round(performance.now() - tokenStartedAt)}`);
      const ai = new GoogleGenAI({
        apiKey: credentials.token,
        // Ephemeral Live API tokens are issued and consumed through v1alpha.
        httpOptions: { apiVersion: "v1alpha" },
      });
      activeRef.current = true;
      const liveConnectStartedAt = performance.now();
      const session = await ai.live.connect({
        model: credentials.model,
        config: {
          responseModalities: [Modality.TEXT],
          inputAudioTranscription: {
            languageCodes: [],
            customVocabulary: [
              "نقطة الشحن", "سارة", "آيفون", "سامسونج", "شاومي", "ريدمي",
              "أوبو", "هواوي", "شاحن", "بطارية", "رصيد", "دفعة",
              "طلب", "تم التسليم", "قيد الشحن", "BIN",
            ],
          },
        },
        callbacks: {
          onopen: () => {
            recordSarahDiagnostic("voice-call", "live_socket_open", `durationMs=${Math.round(performance.now() - liveConnectStartedAt)}`);
            if (activeRef.current) setConnected(true);
          },
          onmessage: (message) => {
            if (!activeRef.current || !message || typeof message !== "object") return;
            const payload = message as unknown as Record<string, unknown>;
            const serverContent = (payload.serverContent || payload.server_content) as Record<string, unknown> | undefined;
            if (!serverContent) return;
            const interim = (serverContent.interimInputTranscription || serverContent.interim_input_transcription) as Record<string, unknown> | undefined;
            const interimText = typeof interim?.text === "string" ? interim.text.trim() : "";
            const input = (serverContent.inputTranscription || serverContent.input_transcription) as Record<string, unknown> | undefined;
            const finalText = typeof input?.text === "string" ? input.text.trim() : "";
            if ((interimText || finalText) && firstAudioSentAtRef.current !== null && !firstTranscriptLoggedRef.current) {
              firstTranscriptLoggedRef.current = true;
              recordSarahDiagnostic("voice-call", "first_transcription_received", `durationMs=${Math.round(performance.now() - firstAudioSentAtRef.current)}`);
            }
            if (interimText && !finalText) setTranscript(interimText);
            if (finalText && finalText !== lastFinalTranscriptRef.current) {
              lastFinalTranscriptRef.current = finalText;
              transcriptRef.current = finalText;
              setTranscript(finalText);
              void handleRecognizedTurn(finalText);
            }
          },
          onerror: (event) => {
            const diagnostic = diagnoseSarahVoiceError(event);
            recordSarahDiagnostic("voice-call", "live_socket_error", `code=${diagnostic.code}; category=${diagnostic.category}; detail=${diagnostic.detail}`);
            if (activeRef.current) setVoiceFailure(event);
          },
          onclose: (event) => {
            const diagnostic = diagnoseSarahVoiceError(event);
            recordSarahDiagnostic("voice-call", "live_socket_closed", `code=${diagnostic.code}; closeCode=${event.code}; wasClean=${event.wasClean}; detail=${diagnostic.detail}`);
            if (activeRef.current) {
              setVoiceFailure(event);
              void stopCall();
            }
          },
        },
      });
      sessionRef.current = session as unknown as LiveSession;
      activeRef.current = true;
      setConnected(true);
      const microphoneStartedAt = performance.now();
      await attachMicrophone();
      recordSarahDiagnostic("voice-call", "microphone_ready", `durationMs=${Math.round(performance.now() - microphoneStartedAt)}; totalMs=${Math.round(performance.now() - connectStartedAt)}`);
    } catch (startError) {
      const diagnostic = diagnoseSarahVoiceError(startError);
      recordSarahDiagnostic("voice-call", "connect_failed", `totalMs=${Math.round(performance.now() - connectStartedAt)}; code=${diagnostic.code}; category=${diagnostic.category}; detail=${diagnostic.detail}`);
      setVoiceFailure(startError);
      await stopCall();
    } finally {
      setConnecting(false);
    }
  };

  const interruptSpeech = () => {
    interruptSpeechRef.current = true;
    try { playbackSourceRef.current?.stop(); } catch {}
  };

  const toggleMic = async () => {
    if (micEnabledRef.current) {
      releaseMicrophone();
      return;
    }
    if (processing || speaking || disabled || !activeRef.current) return;
    try {
      await attachMicrophone();
      setError("");
    } catch {
      setVoiceFailure(new Error("MICROPHONE_PERMISSION_OR_DEVICE_FAILED"));
    }
  };

  const stopCall = async () => {
    activeRef.current = false;
    processingRef.current = false;
    try { sessionRef.current?.close(); } catch {}
    sessionRef.current = null;
    releaseMicrophone();
    try { playbackSourceRef.current?.stop(); } catch {}
    playbackSourceRef.current = null;
    const context = contextRef.current;
    contextRef.current = null;
    if (context && context.state !== "closed") await context.close().catch(() => undefined);
    setConnected(false);
    setMicEnabled(false);
    setProcessing(false);
    setSpeaking(false);
    setTranscript("");
  };

  useEffect(() => {
    const state = error ? "error" : speaking ? "speaking" : processing ? "thinking" : connecting ? "connecting" : connected && micEnabled ? "listening" : "idle";
    onVoiceStateChange?.(state);
  }, [connecting, connected, micEnabled, processing, speaking, error, onVoiceStateChange]);

  useEffect(() => {
    if (disabled && micEnabledRef.current) {
      resumeMicAfterDisabledRef.current = true;
      releaseMicrophone();
    } else if (!disabled && !processing && resumeMicAfterDisabledRef.current && activeRef.current && !processingRef.current) {
      resumeMicAfterDisabledRef.current = false;
      void attachMicrophone().catch(() => setError("تعذر إعادة تشغيل المايك بعد رد سارة. اضغط تشغيل المايك للمحاولة."));
    }
  }, [disabled, processing]);

  useEffect(() => () => {
    onVoiceStateChange?.("idle");
    activeRef.current = false;
    try { sessionRef.current?.close(); } catch {}
    releaseMicrophone();
    try { playbackSourceRef.current?.stop(); } catch {}
    playbackSourceRef.current = null;
    const context = contextRef.current;
    if (context && context.state !== "closed") void context.close().catch(() => undefined);
  }, []);

  return (
    <div className="rounded-2xl border border-emerald-300/70 bg-gradient-to-br from-emerald-50 to-white p-4 shadow-sm dark:border-[#24554b] dark:from-[#0a2b25] dark:to-[#061f1c]">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-emerald-700 text-white"><Volume2 className="h-5 w-5" /></span>
          <div className="min-w-0">
            <div className="font-semibold text-gray-900 dark:text-[#daf1de]">اتصال سارة الصوتي</div>
            <div className="text-xs text-gray-500 dark:text-gray-400">
              {connecting ? "جارٍ فتح الاتصال..." : speaking ? "سارة تتحدث..." : processing ? "سارة تعالج كلامك..." : connected ? micEnabled ? "متصلة — المايك يعمل" : "متصلة — المايك مغلق" : "جاهزة للاتصال"}
            </div>
          </div>
        </div>
        <button type="button" onClick={() => { void stopCall(); onClose(); }} aria-label="إغلاق الاتصال" className="grid h-9 w-9 shrink-0 place-items-center rounded-full hover:bg-black/5 dark:hover:bg-white/5"><X className="h-4 w-4" /></button>
      </div>
      {transcript && <div className="mb-3 rounded-xl bg-white/80 p-3 text-sm leading-6 text-gray-700 dark:bg-black/15 dark:text-gray-200"><span className="mb-1 block text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">ما سمعته سارة</span>{transcript}</div>}
      {error && <div role="alert" className="mb-3 rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/30 dark:text-red-200">
        <p>{error}</p>
        {diagnostic && <details className="mt-2 border-t border-red-200/70 pt-2 dark:border-red-900/50">
          <summary className="cursor-pointer font-semibold">التفاصيل الفنية · {diagnostic.code}</summary>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-[10px] leading-5" dir="ltr">
            <dt>category</dt><dd>{diagnostic.category}</dd>
            {diagnostic.closeCode && <><dt>close_code</dt><dd>{diagnostic.closeCode}</dd></>}
            <dt>event</dt><dd className="break-all">{diagnostic.detail}</dd>
            <dt>time</dt><dd>{diagnostic.timestamp}</dd>
          </dl>
        </details>}
        <button type="button" onClick={() => void startCall(true)} disabled={connecting || disabled} className="mt-2 rounded-lg border border-red-300 px-3 py-1.5 font-semibold dark:border-red-800">إعادة الاتصال برمز جديد</button>
      </div>}
      <div className="flex flex-wrap items-center gap-2">
        {!connected
          ? <button type="button" onClick={() => void startCall()} disabled={connecting || disabled} className="inline-flex items-center gap-2 rounded-xl bg-emerald-700 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50">
              {connecting ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Volume2 className="h-4 w-4" />}
              {connecting ? "جارٍ الاتصال" : "بدء الاتصال"}
            </button>
          : <button type="button" onClick={() => void toggleMic()} disabled={processing || speaking || disabled} className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold disabled:opacity-50 ${micEnabled ? "bg-emerald-700 text-white" : "border border-gray-300 text-gray-700 dark:border-[#31554f] dark:text-gray-200"}`}>
              {micEnabled ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}
              {micEnabled ? "إغلاق المايك" : "تشغيل المايك"}
            </button>}
        {speaking && <button type="button" onClick={interruptSpeech} className="inline-flex items-center gap-2 rounded-xl border border-amber-300 px-4 py-2.5 text-sm font-semibold text-amber-800 dark:border-amber-800 dark:text-amber-200"><Square className="h-4 w-4" /> إيقاف صوت سارة</button>}
        {connected && <button type="button" onClick={() => void stopCall()} className="inline-flex items-center gap-2 rounded-xl border border-red-300 px-4 py-2.5 text-sm font-semibold text-red-700 dark:border-red-900/60 dark:text-red-300"><PhoneOff className="h-4 w-4" /> إنهاء الاتصال</button>}
        {speaking && <span className="inline-flex items-center gap-2 text-xs text-emerald-700 dark:text-emerald-300"><Volume2 className="h-4 w-4 animate-pulse" /> سارة تتحدث</span>}
      </div>
      <p className="mt-3 text-[10px] leading-5 text-gray-500 dark:text-gray-400">الكلام يُحوّل إلى نص ويُرسل إلى محرك سارة الآمن لتنفيذ الطلبات وفق صلاحيات حسابك. يُحفظ النص في المحادثة؛ لا يُسجّل الاتصال الصوتي كاملاً.</p>
    </div>
  );
};

export default SarahVoiceCall;
