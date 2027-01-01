import { GoogleGenAI, InteractionWebRTCTransport } from "@google/genai-live";
import { config } from "../../config/env";
import { getFreshSupabaseAuthToken } from "../supabase/client";
import { sarahLiveControl, type SarahLiveObservation } from "../sarahLiveControl";
import { sarahLiveExecutor, type SarahLiveStep } from "../sarahLiveExecutor";

type LiveWireEvent = {
  event_type?: string;
  status?: string;
  text?: string;
  delta?: unknown;
  transcript?: string;
  source?: string;
  name?: string;
  call_id?: string;
  arguments?: unknown;
  args?: unknown;
  [key: string]: unknown;
};

type LiveSession = {
  receive(): AsyncIterable<unknown>;
  send(event: string | Record<string, unknown>): Promise<void>;
  complete(): Promise<void>;
  detach(): void;
  transport: { setAudioEnabled(enabled: boolean): void };
};

export type SarahLiveRealtimeCallbacks = {
  onState?: (state: "connecting" | "listening" | "speaking" | "executing" | "disconnected" | "error", detail?: string) => void;
  onTranscript?: (source: "user" | "sarah", text: string, final: boolean, transcriptId: string) => void;
  onToolEvent?: (name: string, detail: string) => void;
  onError?: (error: string) => void;
  confirmSensitiveAction?: (step: SarahLiveStep) => Promise<boolean>;
};

export type SarahLiveRealtimeConnection = {
  stop(): Promise<void>;
  setMuted(muted: boolean): void;
  sendText(text: string): Promise<void>;
  isConnected(): boolean;
  startScreenVision(): void;
  stopScreenVision(): void;
};

const SESSION_URL = () => {
  if (!config.supabaseUrl || !config.supabaseAnonKey) throw new Error("SUPABASE_NOT_CONFIGURED");
  return `${config.supabaseUrl.replace(/\/+$/, "")}/functions/v1/sarah-live-session`;
};

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

const safeObservationForModel = (observation: SarahLiveObservation) => ({
  packageName: observation.packageName,
  scope: observation.scope,
  elements: observation.elements.slice(0, 100).map((item) => ({
    index: item.index,
    className: item.className,
    text: item.password || item.editable ? "" : item.text.slice(0, 160),
    description: item.description.slice(0, 120),
    viewId: item.viewId.slice(0, 120),
    clickable: item.clickable,
    editable: item.editable,
    enabled: item.enabled,
    focused: item.focused,
    password: item.password,
    bounds: item.bounds,
  })),
});

export class SarahLiveRealtimeClient {
  private session: LiveSession | null = null;
  private mediaStream: MediaStream | null = null;
  private transport: InstanceType<typeof InteractionWebRTCTransport> | null = null;
  private closed = false;
  private processingTool = false;
  private callbacks: SarahLiveRealtimeCallbacks = {};
  private clientAi: GoogleGenAI | null = null;
  private interactionId = "";
  private audioElement: HTMLAudioElement | null = null;
  private toolQueue: Promise<void> = Promise.resolve();
  private screenVisionTimer: ReturnType<typeof setInterval> | null = null;
  private screenCaptureInFlight = false;

  async connect(audioElement: HTMLAudioElement, callbacks: SarahLiveRealtimeCallbacks = {}): Promise<SarahLiveRealtimeConnection> {
    if (this.session) await this.stop();
    this.callbacks = callbacks;
    this.audioElement = audioElement;
    this.closed = false;
    this.callbacks.onState?.("connecting", "تهيئة جلسة Gemini Live");

    try {
      // Acquire microphone permission and media before creating a server interaction.
      // A denied permission must not leave an unused Live interaction occupying a session slot.
      await sarahLiveControl.requestMicrophonePermission();
      this.mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });

      const auth = await getFreshSupabaseAuthToken();
      if (!auth.token) throw new Error(auth.reason || "AUTH_SESSION_REQUIRED");
      const response = await fetch(SESSION_URL(), {
        method: "POST",
        headers: {
          apikey: config.supabaseAnonKey,
          Authorization: `Bearer ${auth.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
        cache: "no-store",
      });
      const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok || payload?.ok !== true || typeof payload.interactionId !== "string" || typeof payload.authToken !== "string") {
        throw new Error(typeof payload?.error === "string" ? payload.error : "SARAH_LIVE_SESSION_CREATE_FAILED");
      }

      const clientAi = new GoogleGenAI({ apiKey: payload.authToken, apiVersion: "v1beta" });
      this.clientAi = clientAi;
      this.interactionId = payload.interactionId;
      const transport = new InteractionWebRTCTransport({ mediaStream: this.mediaStream, audioElement });
      this.transport = transport;
      this.session = await clientAi.interactions.connect(
        this.interactionId,
        { transport, api_version: "v1beta" },
        { timeout_ms: 30000 },
      ) as unknown as LiveSession;

      this.callbacks.onState?.("listening", "اتصال صوتي مباشر جاهز");
      void this.receiveLoop();
      return {
        stop: () => this.stop(),
        setMuted: (muted) => this.session?.transport.setAudioEnabled(!muted),
        sendText: (text) => this.sendText(text),
        isConnected: () => Boolean(this.session && !this.closed),
        startScreenVision: () => this.startScreenVision(),
        stopScreenVision: () => this.stopScreenVision(),
      };
    } catch (error) {
      this.closed = true;
      this.releaseMedia();
      this.clientAi = null;
      this.interactionId = "";
      this.audioElement = null;
      throw error;
    }
  }
  async sendText(text: string): Promise<void> {
    const clean = text.trim();
    if (!clean || clean.length > 1200) return;
    if (!this.session || this.closed) throw new Error("SARAH_LIVE_NOT_CONNECTED");
    await this.session.send(clean);
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    sarahLiveExecutor.cancel();
    this.stopScreenVision();
    const session = this.session;
    this.session = null;
    try { if (session) await session.complete(); } catch { /* The media still must be released. */ }
    this.releaseMedia();
    this.clientAi = null;
    this.interactionId = "";
    this.audioElement = null;
    this.callbacks.onState?.("disconnected");
  }

  private startScreenVision() {
    if (this.screenVisionTimer || !this.session || this.closed) return;
    const sendFrame = async () => {
      if (this.screenCaptureInFlight || !this.session || this.closed) return;
      this.screenCaptureInFlight = true;
      try {
        const frame = await sarahLiveControl.captureScreen();
        const estimatedBytes = Math.floor(frame.data.length * 0.75);
        if (frame.mimeType === "image/jpeg" && estimatedBytes <= 48 * 1024 && this.session && !this.closed) {
          await this.session.send({ event_type: "input.video.append", mime_type: "image/jpeg", data: frame.data });
        } else {
          this.callbacks.onError?.("SARAH_LIVE_SCREEN_FRAME_TOO_LARGE");
        }
      } catch (error) {
        this.callbacks.onError?.(error instanceof Error ? error.message : "SARAH_LIVE_SCREEN_CAPTURE_FAILED");
      } finally {
        this.screenCaptureInFlight = false;
      }
    };
    void sendFrame();
    this.screenVisionTimer = setInterval(() => { void sendFrame(); }, 1000);
    this.callbacks.onToolEvent?.("screen_vision", "بدأت مشاركة الشاشة بمعدل إطار واحد في الثانية.");
  }

  private stopScreenVision() {
    if (this.screenVisionTimer) clearInterval(this.screenVisionTimer);
    this.screenVisionTimer = null;
    this.callbacks.onToolEvent?.("screen_vision", "توقفت مشاركة الشاشة.");
  }

  private releaseMedia() {
    this.mediaStream?.getTracks().forEach((track) => track.stop());
    this.mediaStream = null;
    this.transport = null;
  }

  private async receiveLoop() {
    while (!this.closed && this.session) {
      const activeSession = this.session;
      let reconnectRequested = false;
      try {
        for await (const raw of activeSession.receive()) {
          if (this.closed || this.session !== activeSession) break;
          const event = record(raw) as LiveWireEvent | null;
          if (!event || typeof event.event_type !== "string") continue;
          const type = event.event_type;
          if (type === "output.transcript.start" || type === "output.transcript.delta" || type === "output.transcript.stop") {
            const source = event.source === "user" ? "user" : event.source === "model" ? "sarah" : null;
            const transcriptId = typeof event.transcript_id === "string" ? event.transcript_id : "";
            const delta = record(event.delta);
            const text = typeof event.text === "string" ? event.text
              : typeof delta?.text === "string" ? delta.text : "";
            if (source && transcriptId) {
              this.callbacks.onTranscript?.(source, text, type === "output.transcript.stop", transcriptId);
              this.callbacks.onState?.(source === "user" ? "listening" : "speaking");
            }
          } else if (type === "function_call") {
            this.enqueueFunctionCall(event);
          } else if (type === "output.interrupted") {
            this.callbacks.onState?.("listening", "تمت مقاطعة رد سارة بسبب كلامك.");
          } else if (type === "interaction.requires_reconnection") {
            reconnectRequested = true;
            break;
          } else if (type === "interaction.completed" || type === "interaction.cancelled" || type === "interaction.canceled") {
            this.callbacks.onState?.("disconnected", type);
            await this.stop();
            return;
          } else if (type === "error") {
            const error = record(event.error);
            this.callbacks.onError?.(typeof error?.message === "string" ? error.message : "SARAH_LIVE_STREAM_ERROR");
          }
        }
      } catch (error) {
        if (this.closed) break;
        const message = error instanceof Error ? error.message : "SARAH_LIVE_STREAM_ERROR";
        this.callbacks.onState?.("error", message);
        this.callbacks.onError?.(message);
        await this.stop();
        return;
      }
      if (this.closed) break;
      if (reconnectRequested) {
        await this.reconnectWebRtcLeg();
        continue;
      }
      // A stream that ends without a terminal event is still a disconnected session.
      await this.stop();
      break;
    }
  }

  private async reconnectWebRtcLeg() {
    const previous = this.session;
    if (!previous || !this.clientAi || !this.audioElement || !this.mediaStream || this.closed) return;
    this.callbacks.onState?.("connecting", "إعادة ربط جلسة الصوت الحية...");
    try {
      previous.detach();
      const transport = new InteractionWebRTCTransport({ mediaStream: this.mediaStream, audioElement: this.audioElement });
      this.session = await this.clientAi.interactions.connect(
        this.interactionId,
        { transport, api_version: "v1beta" },
        { timeout_ms: 30000 },
      ) as unknown as LiveSession;
      this.transport = transport;
      this.callbacks.onState?.("listening", "عاد الاتصال الصوتي المباشر.");
    } catch (error) {
      const message = error instanceof Error ? error.message : "SARAH_LIVE_RECONNECTION_FAILED";
      this.callbacks.onState?.("error", message);
      this.callbacks.onError?.(message);
      await this.stop();
    }
  }

  private enqueueFunctionCall(event: LiveWireEvent) {
    this.toolQueue = this.toolQueue
      .then(() => this.handleFunctionCall(event))
      .catch((error) => this.callbacks.onError?.(error instanceof Error ? error.message : "SARAH_LIVE_TOOL_QUEUE_FAILED"));
  }

  private async handleFunctionCall(event: LiveWireEvent) {
    if (this.processingTool || !this.session || this.closed) return;
    const name = typeof event.name === "string" ? event.name : "";
    const callId = typeof event.call_id === "string" ? event.call_id : "";
    const args = record(event.arguments ?? event.args) || {};
    if (!name || !callId) return;
    this.processingTool = true;
    this.callbacks.onState?.("executing", name);
    this.callbacks.onToolEvent?.(name, "بدأ تنفيذ طلب Sarah Live");
    let result: Record<string, unknown>;
    let isError = false;
    try {
      if (name === "sarah_live_observe_screen") {
        const observation = await sarahLiveControl.observeScreen();
        result = safeObservationForModel(observation);
      } else if (name === "sarah_live_ui_action") {
        const action = typeof args.action === "string" ? args.action : "";
        const expectedVisibleText = typeof args.expected_visible_text === "string" ? args.expected_visible_text.trim() : "";
        const beforeAction = await sarahLiveControl.observeScreen();
        if (!expectedVisibleText && (action === "home" || action === "recents")) {
          throw new Error("SARAH_LIVE_EXPECTED_STATE_REQUIRED_FOR_NAVIGATION");
        }
        let step: SarahLiveStep;
        const expected = action === "type_text"
          ? { packageName: beforeAction.packageName, mustChange: false }
          : expectedVisibleText
            ? { containsText: expectedVisibleText, mustChange: true }
            : { packageName: beforeAction.packageName, mustChange: true };
        const common = { id: crypto.randomUUID(), expected };
        switch (action) {
          case "tap_text": {
            const label = typeof args.target_text === "string" ? args.target_text.trim() : "";
            if (!label) throw new Error("SARAH_LIVE_TARGET_REQUIRED");
            step = { ...common, kind: "tapText", label };
            break;
          }
          case "type_text": {
            const text = typeof args.text === "string" ? args.text : "";
            if (!text || text.length > 500) throw new Error("SARAH_LIVE_TEXT_REQUIRED");
            step = { ...common, kind: "typeText", text, sensitive: false };
            break;
          }
          case "scroll_forward":
          case "scroll_backward":
            step = { ...common, kind: "scroll", direction: action === "scroll_forward" ? "forward" : "backward" };
            break;
          case "back":
          case "home":
          case "recents":
            step = { ...common, kind: "navigate", action: action === "back" ? "BACK" : action === "home" ? "HOME" : "RECENTS" };
            break;
          default: throw new Error("SARAH_LIVE_ACTION_UNSUPPORTED");
        }
        await sarahLiveExecutor.execute(
          { scope: (await sarahLiveControl.getStatus()).scope, steps: [step], maxDurationMs: 12000 },
          (progress) => this.callbacks.onToolEvent?.(name, progress.message),
          this.callbacks.confirmSensitiveAction,
        );
        result = { completed: true, verifiedBy: expectedVisibleText };
      } else {
        throw new Error("SARAH_LIVE_TOOL_NOT_ALLOWED");
      }
    } catch (error) {
      isError = true;
      result = { error: error instanceof Error ? error.message : "SARAH_LIVE_TOOL_FAILED" };
    } finally {
      this.processingTool = false;
    }
    if (this.session && !this.closed) {
      await this.session.send({
        event_type: "function_result",
        call_id: callId,
        name,
        is_error: isError,
        result,
      }).catch(() => undefined);
    }
    this.callbacks.onState?.("listening");
  }
}

export const createSarahLiveRealtimeClient = () => new SarahLiveRealtimeClient();
