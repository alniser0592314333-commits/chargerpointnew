import React, { useEffect, useRef, useState } from "react";
import { GoogleGenAI, Modality, Type, Behavior } from "@google/genai";
import { LoaderCircle, Mic, MicOff, PhoneOff, Volume2, X, Square } from "lucide-react";
import { sarahVoiceService } from "../../services/ai/sarahVoiceService";
import { diagnoseSarahVoiceError, sarahVoiceErrorMessage, type SarahVoiceDiagnostic } from "../../services/ai/sarahVoiceDiagnostics";
import { recordSarahDiagnostic } from "../../services/ai/sarahDiagnosticsJournal";

type LiveSession = {
  sendRealtimeInput: (input: { audio?: { data: string; mimeType: string }; audioStreamEnd?: boolean }) => void;
  sendToolResponse: (input: { functionResponses: Array<{ id: string; name: string; response: Record<string, unknown> }> }) => void;
  close: () => void;
};

type Props = {
  accountId: string;
  onSendTranscript: (text: string, onAssistantResponse: (answer: string) => Promise<void>) => Promise<void>;
  onLiveTurnCompleted?: (userText: string, assistantText: string) => Promise<void>;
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

const SarahVoiceCall: React.FC<Props> = ({ accountId, onSendTranscript, onLiveTurnCompleted, onClose, disabled = false, onPrepareSession, onVoiceStateChange }) => {
  const [connecting, setConnecting] = useState(false);
  const [connected, setConnected] = useState(false);
  const [micEnabled, setMicEnabled] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [assistantTranscript, setAssistantTranscript] = useState("");
  const [error, setError] = useState("");
  const [reconnectNotice, setReconnectNotice] = useState("");
  const [diagnostic, setDiagnostic] = useState<SarahVoiceDiagnostic | null>(null);
  const setVoiceFailure = (failure: unknown) => {
    const next = diagnoseSarahVoiceError(failure);
    setDiagnostic(next);
    recordSarahDiagnostic("voice-call", next.code, next.detail + (next.closeCode ? ` | closeCode=${next.closeCode}` : ""));
    setError(sarahVoiceErrorMessage(next, document.documentElement.lang === "en"));
  };
  const sessionRef = useRef<LiveSession | null>(null);
  const connectSessionRef = useRef<((handle?: string) => Promise<LiveSession>) | null>(null);
  const liveConnectionEpochRef = useRef(0);
  const resumptionHandleRef = useRef<string | null>(null);
  const resumingRef = useRef(false);
  const streamRef = useRef<MediaStream | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const muteGainRef = useRef<GainNode | null>(null);
  const transcriptRef = useRef("");
  const assistantTranscriptRef = useRef("");
  const resumeMicAfterDisabledRef = useRef(false);
  const processingRef = useRef(false);
  const toolHandledTurnRef = useRef(false);
  const toolInFlightRef = useRef(false);
  const micEnabledRef = useRef(false);
  const playbackSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const playbackQueueRef = useRef<Promise<void>>(Promise.resolve());
  const playbackGenerationRef = useRef(0);
  const playbackCursorRef = useRef(0);
  const activeRef = useRef(false);
  const firstAudioSentAtRef = useRef<number | null>(null);
  const firstTranscriptLoggedRef = useRef(false);
  const firstResponseAudioLoggedRef = useRef(false);

  const releaseMicrophone = () => {
    try { sessionRef.current?.sendRealtimeInput({ audioStreamEnd: true }); } catch {}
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
        if (!activeRef.current || !micEnabledRef.current || !sessionRef.current) return;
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

  const enqueueNativeAudio = (base64Audio: string, mimeType = "audio/pcm;rate=24000") => {
    if (!base64Audio || !activeRef.current) return;
    if (firstAudioSentAtRef.current !== null && !firstResponseAudioLoggedRef.current) {
      firstResponseAudioLoggedRef.current = true;
      recordSarahDiagnostic("voice-call", "first_output_audio_received", `durationMs=${Math.round(performance.now() - firstAudioSentAtRef.current)}`);
    }
    const generation = playbackGenerationRef.current;
    // Decode chunks in arrival order, but schedule them against AudioContext time.
    // This avoids waiting for each complete chunk before preparing the next one.
    playbackQueueRef.current = playbackQueueRef.current.then(async () => {
      if (!activeRef.current || generation !== playbackGenerationRef.current) return;
      const context = contextRef.current;
      if (!context || context.state === "closed") return;
      const binary = atob(base64Audio);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
      let audioBlob: Blob;
      if (/audio\/(?:pcm|l16)/i.test(mimeType)) {
        const rate = Number(mimeType.match(/rate=(\d+)/i)?.[1] || 24000);
        const wav = new ArrayBuffer(44 + bytes.length);
        const view = new DataView(wav);
        const write = (offset: number, value: string) => {
          for (let index = 0; index < value.length; index++) view.setUint8(offset + index, value.charCodeAt(index));
        };
        write(0, "RIFF"); view.setUint32(4, 36 + bytes.length, true); write(8, "WAVE");
        write(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
        view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
        view.setUint16(32, 2, true); view.setUint16(34, 16, true); write(36, "data");
        view.setUint32(40, bytes.length, true); new Uint8Array(wav, 44).set(bytes);
        audioBlob = new Blob([wav], { type: "audio/wav" });
      } else {
        audioBlob = new Blob([bytes], { type: mimeType });
      }
      if (context.state === "suspended") await context.resume();
      const buffer = await context.decodeAudioData(await audioBlob.arrayBuffer());
      if (!activeRef.current || generation !== playbackGenerationRef.current) return;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      playbackSourcesRef.current.add(source);
      const startAt = Math.max(context.currentTime + 0.025, playbackCursorRef.current);
      playbackCursorRef.current = startAt + buffer.duration;
      source.onended = () => {
        playbackSourcesRef.current.delete(source);
        if (playbackSourcesRef.current.size === 0 && generation === playbackGenerationRef.current) setSpeaking(false);
      };
      setSpeaking(true);
      source.start(startAt);
    }).catch((audioError) => {
      recordSarahDiagnostic("voice-native-playback", audioError instanceof Error ? audioError.name : "LIVE_AUDIO_PLAYBACK_FAILED");
      setError("وصل صوت سارة لكن تعذر تشغيله على الجهاز.");
      setSpeaking(false);
    });
  };

  const handleLiveToolCall = async (toolCall: Record<string, unknown>) => {
    const calls = Array.isArray(toolCall.functionCalls) ? toolCall.functionCalls
      : Array.isArray(toolCall.function_calls) ? toolCall.function_calls : [];
    if (!calls.length || toolInFlightRef.current) return;
    if (calls.length !== 1) {
      for (const rawCall of calls) {
        if (!rawCall || typeof rawCall !== "object") continue;
        const call = rawCall as Record<string, unknown>;
        if (typeof call.id === "string" && typeof call.name === "string") {
          sessionRef.current?.sendToolResponse({
            functionResponses: [{ id: call.id, name: call.name, response: { error: "Submit one complete Sarah request envelope; do not split dependent business steps into parallel calls. No operation was executed." } }],
          });
        }
      }
      return;
    }
    toolInFlightRef.current = true;
    processingRef.current = true;
    setProcessing(true);
    try {
      for (const rawCall of calls) {
        if (!rawCall || typeof rawCall !== "object") continue;
        const call = rawCall as Record<string, unknown>;
        const id = typeof call.id === "string" ? call.id : "";
        const name = typeof call.name === "string" ? call.name : "";
        const args = call.args && typeof call.args === "object" ? call.args as Record<string, unknown> : {};
        if (!id || name !== "sarah_execute_request" || typeof args.request !== "string" || !args.request.trim()) {
          if (id && name) sessionRef.current?.sendToolResponse({
            functionResponses: [{ id, name, response: { error: "Unsupported or invalid Sarah action request. No operation was executed." } }],
          });
          continue;
        }
        toolHandledTurnRef.current = true;
        let verifiedAnswer = "";
        try {
          await onSendTranscript(args.request.trim(), async (value) => { verifiedAnswer = value; });
          sessionRef.current?.sendToolResponse({
            functionResponses: [{
              id, name,
              response: verifiedAnswer
                ? { result: verifiedAnswer, verified_by_existing_sarah_pipeline: true }
                : { error: "No confirmed result was returned. Do not claim that the requested operation succeeded." },
            }],
          });
        } catch (toolError) {
          sessionRef.current?.sendToolResponse({
            functionResponses: [{
              id, name,
              response: { error: toolError instanceof Error ? toolError.message.slice(0, 160) : "SARAH_ACTION_FAILED", operation_status: "not_confirmed" },
            }],
          });
        }
      }
    } finally {
      toolInFlightRef.current = false;
      processingRef.current = false;
      if (activeRef.current) setProcessing(false);
    }
  };

  const resumeLiveSession = async (reason: "go_away" | "socket_closed") => {
    const connectSession = connectSessionRef.current;
    const handle = resumptionHandleRef.current;
    if (!activeRef.current || !connectSession || !handle || resumingRef.current || toolInFlightRef.current) return false;
    resumingRef.current = true;
    const shouldRestoreMicrophone = micEnabledRef.current;
    // Stop sending frames to the socket being replaced. For a GoAway transition,
    // close the old transport before opening the resumed connection.
    if (shouldRestoreMicrophone) releaseMicrophone();
    if (reason === "go_away" && sessionRef.current) {
      const expiringSession = sessionRef.current;
      sessionRef.current = null;
      try { expiringSession.close(); } catch {}
    }
    setConnecting(true);
    setError("");
    recordSarahDiagnostic("voice-call", "live_session_resume_started", `reason=${reason}`);
    try {
      await connectSession(handle);
      if (!activeRef.current) return false;
      if (resumptionHandleRef.current === handle) resumptionHandleRef.current = null;
      if (shouldRestoreMicrophone) await attachMicrophone();
      if (!activeRef.current) return false;
      setConnected(true);
      setConnecting(false);
      setError("");
      setReconnectNotice("رجع الاتصال. إذا انقطع آخر كلامك أثناء الانقطاع، كرر آخر جملة.");
      recordSarahDiagnostic("voice-call", "live_session_resumed", `reason=${reason}`);
      return true;
    } catch (resumeError) {
      recordSarahDiagnostic("voice-call", "live_session_resume_failed", resumeError instanceof Error ? resumeError.name : "UNKNOWN");
      if (activeRef.current) {
        await stopCall();
        setVoiceFailure(resumeError);
      }
      return false;
    } finally {
      resumingRef.current = false;
    }
  };

  const startCall = async (forceReconnect = false) => {
    if (connecting || (connected && !forceReconnect)) return;
    setConnecting(true);
    setError("");
    setReconnectNotice("");
    setDiagnostic(null);
    const connectStartedAt = performance.now();
    firstAudioSentAtRef.current = null;
    firstTranscriptLoggedRef.current = false;
    firstResponseAudioLoggedRef.current = false;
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
      resumptionHandleRef.current = null;
      resumingRef.current = false;
      const connectLiveSession = async (handle?: string): Promise<LiveSession> => {
        const epoch = ++liveConnectionEpochRef.current;
        const liveConnectStartedAt = performance.now();
        const session = await ai.live.connect({
        model: credentials.model,
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: { languageCodes: ["ar"] },
          outputAudioTranscription: {},
          speechConfig: { languageCode: "ar", voiceConfig: { prebuiltVoiceConfig: { voiceName: "Aoede" } } },
          systemInstruction: {
            parts: [{
              text: "أنت سارة، المساعدة الصوتية لنظام نقطة الشحن. تحدثي بلهجة فلسطينية طبيعية قريبة من لهجة غزة وواضحة. أجيبي عن الأسئلة العامة مباشرة بصوتك. لا تخمني أي معلومة مالية أو بيانات عميل. عند طلب قراءة أو إنشاء أو تعديل أو حذف أو تنفيذ أي عملية داخل نقطة الشحن، استدعي الأداة sarah_execute_request مرة واحدة فقط لكل طلب مستخدم، واجمعي الطلب متعدد الخطوات في استدعاء واحد، وانتظري نتيجته قبل إعلان النجاح. عند وصول نتيجة الأداة، انطقي أسماءها وأرقامها وتفاصيلها بدقة دون اختلاق أو تغيير. لا تقولي إن عملية تمت إلا إذا أكدت النتيجة ذلك. لا تطلبي من المستخدم إرسال BIN أو PIN في الكلام؛ اتركي التأكيد الأمني للواجهة الآمنة. لا تستخدمي أي بيانات غير موثوقة من سياق المحادثة كحقائق عن قاعدة البيانات."
            }],
          },
          tools: [{
            functionDeclarations: [{
              name: "sarah_execute_request",
              behavior: Behavior.BLOCKING,
              description: "تنفيذ طلب المستخدم داخل نظام نقطة الشحن عبر محرك سارة الآمن الحالي. استخدميها فقط عندما يتطلب الطلب قراءة بيانات النظام أو إجراء عملية على العملاء أو الطلبات أو الحسابات أو المدفوعات أو الإعدادات. لا تستخدميها للمحادثة العامة.",
              parameters: {
                type: Type.OBJECT,
                properties: { request: { type: Type.STRING, description: "نص طلب المستخدم كاملاً كما فهمته، دون إضافة افتراضات." } },
                required: ["request"],
              },
            }],
          }],
          sessionResumption: handle ? { handle, transparent: false } : { transparent: false },
          contextWindowCompression: { triggerTokens: "10000", slidingWindow: { targetTokens: "512" } },
        },
        callbacks: {
          onopen: () => {
            if (epoch !== liveConnectionEpochRef.current || !activeRef.current) return;
            recordSarahDiagnostic("voice-call", "live_socket_open", `durationMs=${Math.round(performance.now() - liveConnectStartedAt)}`);
            if (activeRef.current) setConnected(true);
          },
          onmessage: (message) => {
            if (epoch !== liveConnectionEpochRef.current || !activeRef.current || !message || typeof message !== "object") return;
            const payload = message as unknown as Record<string, unknown>;
            const resumptionUpdate = (payload.sessionResumptionUpdate || payload.session_resumption_update) as Record<string, unknown> | undefined;
            if (resumptionUpdate) {
              const newHandle = typeof resumptionUpdate.newHandle === "string" ? resumptionUpdate.newHandle : "";
              if (resumptionUpdate.resumable === true && newHandle) {
                resumptionHandleRef.current = newHandle;
                recordSarahDiagnostic("voice-call", "live_session_checkpoint_ready");
              } else {
                // A checkpoint marked non-resumable (for example during generation
                // or a tool call) invalidates any older checkpoint.
                resumptionHandleRef.current = null;
                recordSarahDiagnostic("voice-call", "live_session_checkpoint_unavailable");
              }
            }
            const goAway = (payload.goAway || payload.go_away) as Record<string, unknown> | undefined;
            if (goAway) {
              recordSarahDiagnostic("voice-call", "live_session_go_away", typeof goAway.timeLeft === "string" ? goAway.timeLeft : "scheduled_close");
              void resumeLiveSession("go_away");
            }
            const toolCall = (payload.toolCall || payload.tool_call) as Record<string, unknown> | undefined;
            if (toolCall) void handleLiveToolCall(toolCall);
            const serverContent = (payload.serverContent || payload.server_content) as Record<string, unknown> | undefined;
            if (!serverContent) return;
            if (serverContent.interrupted === true) {
              playbackGenerationRef.current += 1;
              for (const source of playbackSourcesRef.current) { try { source.stop(); } catch {} }
              playbackSourcesRef.current.clear();
              playbackCursorRef.current = 0;
              setSpeaking(false);
            }
            const interim = (serverContent.interimInputTranscription || serverContent.interim_input_transcription) as Record<string, unknown> | undefined;
            const interimText = typeof interim?.text === "string" ? interim.text.trim() : "";
            const input = (serverContent.inputTranscription || serverContent.input_transcription) as Record<string, unknown> | undefined;
            const inputText = typeof input?.text === "string" ? input.text.trim() : "";
            if (interimText) {
              setReconnectNotice("");
              setTranscript(transcriptRef.current ? transcriptRef.current + interimText : interimText);
            }
            if (inputText) {
              setReconnectNotice("");
              if (firstAudioSentAtRef.current !== null && !firstTranscriptLoggedRef.current) {
                firstTranscriptLoggedRef.current = true;
                recordSarahDiagnostic("voice-call", "first_transcription_received", `durationMs=${Math.round(performance.now() - firstAudioSentAtRef.current)}`);
              }
              transcriptRef.current = [transcriptRef.current, inputText].filter(Boolean).join(" ").slice(-12000);
              setTranscript(transcriptRef.current);
            }
            const output = (serverContent.outputTranscription || serverContent.output_transcription) as Record<string, unknown> | undefined;
            const outputText = typeof output?.text === "string" ? output.text.trim() : "";
            if (outputText) {
              assistantTranscriptRef.current = [assistantTranscriptRef.current, outputText].filter(Boolean).join(" ").slice(-12000);
              setAssistantTranscript(assistantTranscriptRef.current);
            }
            const modelTurn = serverContent.modelTurn || serverContent.model_turn;
            const parts = modelTurn && typeof modelTurn === "object" && Array.isArray((modelTurn as Record<string, unknown>).parts)
              ? (modelTurn as Record<string, unknown>).parts as unknown[] : [];
            for (const rawPart of parts) {
              if (!rawPart || typeof rawPart !== "object") continue;
              const part = rawPart as Record<string, unknown>;
              const inlineData = (part.inlineData || part.inline_data) as Record<string, unknown> | undefined;
              if (typeof inlineData?.data === "string") {
                void enqueueNativeAudio(inlineData.data, typeof inlineData.mimeType === "string" ? inlineData.mimeType : "audio/pcm;rate=24000");
              }
            }
            if (serverContent.turnComplete === true || serverContent.turn_complete === true) {
              const userText = transcriptRef.current.trim();
              const assistantText = assistantTranscriptRef.current.trim();
              if (!toolHandledTurnRef.current && (userText || assistantText)) {
                void onLiveTurnCompleted?.(userText, assistantText).catch((persistError) => {
                  recordSarahDiagnostic("voice-live-archive", "persist_failed", persistError instanceof Error ? persistError.name : "UNKNOWN");
                  setError("المحادثة لم تُحفظ بعد؛ بقيت ظاهرة مؤقتاً. تحقق من الاتصال قبل إغلاقها.");
                });
              }
              transcriptRef.current = "";
              assistantTranscriptRef.current = "";
              toolHandledTurnRef.current = false;
              setTranscript("");
              setAssistantTranscript("");
              if (!toolInFlightRef.current) {
                processingRef.current = false;
                setProcessing(false);
              }
            }
          },
          onerror: (event) => {
            if (epoch !== liveConnectionEpochRef.current || !activeRef.current) return;
            const diagnostic = diagnoseSarahVoiceError(event);
            recordSarahDiagnostic("voice-call", "live_socket_error", `code=${diagnostic.code}; category=${diagnostic.category}; detail=${diagnostic.detail}`);
            if (activeRef.current) setVoiceFailure(event);
          },
          onclose: (event) => {
            if (epoch !== liveConnectionEpochRef.current) return;
            const diagnostic = diagnoseSarahVoiceError(event);
            recordSarahDiagnostic("voice-call", "live_socket_closed", `code=${diagnostic.code}; closeCode=${event.code}; wasClean=${event.wasClean}; detail=${diagnostic.detail}`);
            if (activeRef.current) {
              if (resumptionHandleRef.current && !toolInFlightRef.current) {
                void resumeLiveSession("socket_closed");
              } else {
                setVoiceFailure(event);
                void stopCall();
              }
            }
          },
        },
        });
        if (epoch !== liveConnectionEpochRef.current || !activeRef.current) {
          session.close();
          throw new Error("LIVE_SESSION_SUPERSEDED");
        }
        const previousSession = sessionRef.current;
        sessionRef.current = session as unknown as LiveSession;
        if (previousSession && previousSession !== session) {
          try { previousSession.close(); } catch {}
        }
        return session as unknown as LiveSession;
      };

      connectSessionRef.current = connectLiveSession;
      await connectLiveSession();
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
    playbackGenerationRef.current += 1;
    for (const source of playbackSourcesRef.current) { try { source.stop(); } catch {} }
    playbackSourcesRef.current.clear();
    playbackCursorRef.current = 0;
    setSpeaking(false);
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
    liveConnectionEpochRef.current += 1;
    connectSessionRef.current = null;
    playbackGenerationRef.current += 1;
    processingRef.current = false;
    try { sessionRef.current?.close(); } catch {}
    sessionRef.current = null;
    resumptionHandleRef.current = null;
    resumingRef.current = false;
    releaseMicrophone();
    for (const source of playbackSourcesRef.current) { try { source.stop(); } catch {} }
    playbackSourcesRef.current.clear();
    playbackCursorRef.current = 0;
    const context = contextRef.current;
    contextRef.current = null;
    if (context && context.state !== "closed") await context.close().catch(() => undefined);
    setConnected(false);
    setMicEnabled(false);
    setProcessing(false);
    setSpeaking(false);
    setTranscript("");
    setAssistantTranscript("");
    transcriptRef.current = "";
    assistantTranscriptRef.current = "";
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
    for (const source of playbackSourcesRef.current) { try { source.stop(); } catch {} }
    playbackSourcesRef.current.clear();
    playbackCursorRef.current = 0;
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
      {transcript && <div className="mb-3 rounded-xl bg-white/80 p-3 text-sm leading-6 text-gray-700 dark:bg-black/15 dark:text-gray-200"><span className="mb-1 block text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">كلامك</span>{transcript}</div>}
      {assistantTranscript && <div className="mb-3 rounded-xl border border-emerald-200 bg-emerald-50/80 p-3 text-sm leading-6 text-gray-700 dark:border-[#24554b] dark:bg-[#092923] dark:text-gray-200"><span className="mb-1 block text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">رد سارة الصوتي</span>{assistantTranscript}</div>}
      {reconnectNotice && <div role="status" className="mb-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950/25 dark:text-amber-200">{reconnectNotice}</div>}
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
          : <button type="button" onClick={() => void toggleMic()} disabled={disabled} className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold disabled:opacity-50 ${micEnabled ? "bg-emerald-700 text-white" : "border border-gray-300 text-gray-700 dark:border-[#31554f] dark:text-gray-200"}`}>
              {micEnabled ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}
              {micEnabled ? "إغلاق المايك" : "تشغيل المايك"}
            </button>}
        {speaking && <button type="button" onClick={interruptSpeech} className="inline-flex items-center gap-2 rounded-xl border border-amber-300 px-4 py-2.5 text-sm font-semibold text-amber-800 dark:border-amber-800 dark:text-amber-200"><Square className="h-4 w-4" /> إيقاف صوت سارة</button>}
        {connected && <button type="button" onClick={() => void stopCall()} className="inline-flex items-center gap-2 rounded-xl border border-red-300 px-4 py-2.5 text-sm font-semibold text-red-700 dark:border-red-900/60 dark:text-red-300"><PhoneOff className="h-4 w-4" /> إنهاء الاتصال</button>}
        {speaking && <span className="inline-flex items-center gap-2 text-xs text-emerald-700 dark:text-emerald-300"><Volume2 className="h-4 w-4 animate-pulse" /> سارة تتحدث</span>}
      </div>
      <p className="mt-3 text-[10px] leading-5 text-gray-500 dark:text-gray-400">الصوت والنص يعملان في جلسة واحدة. طلبات النظام فقط تُحوّل إلى أداة سارة الآمنة، وتُحفظ النصوص والنتائج في المحادثة؛ لا يُسجّل الصوت الخام.</p>
    </div>
  );
};

export default SarahVoiceCall;
