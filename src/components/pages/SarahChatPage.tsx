import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, Sparkles, AlertCircle, X, LogOut, MessageSquare, ClipboardCopy, Check, Search, ChevronUp, ChevronDown, Mic, Square, Play, LoaderCircle, AudioLines } from "lucide-react";
import { sarahChatService, SarahPartialTaskError, SarahServiceError, type SarahPendingBinAction, type SarahTaskProgress } from "../../services/ai/sarahChatService";
import { sendSmsUsingSystemDefaultSim } from "../../services/nativeSms";
import { UserSession } from "../../services/auth/authService";
import { Button } from "../ui/Button";
import { SarahMessageContent } from "./SarahMessageContent";
import { canResumeBinConfirmationState, isPendingBinConfirmationRecord, sarahInputQueue, SarahInputRecord } from "../../application/ai/sarahInputQueue";
import { sarahConversationStore, type SarahConversationCursor } from "../../application/ai/sarahConversationStore";
import { SarahAccountOperationScope } from "../../application/ai/sarahAccountOperationScope";
import { buildSarahHistorySnapshot } from "../../application/ai/sarahHistory";
import { localDb } from "../../infrastructure/localDb/localDb";
import { isBinRequiredOutboxCommand } from "../../infrastructure/sync/binAuthorization";
import { globalSyncBridge } from "../../infrastructure/sync/syncBridge";
import { invokeSupabaseRpc, subscribeToOwnAdminPermissionEpoch } from "../../services/supabase/client";
import type { SarahLocalSyncActionResult, SarahLocalSyncContext } from "../../services/ai/sarahChatService";
import { sarahVoiceService } from "../../services/ai/sarahVoiceService";
import SarahAvatar, { type SarahPresenceState } from "./SarahAvatar";
import { useI18n } from "../../i18n/i18nContext";
import SarahVoiceCall from "./SarahVoiceCall";
import SarahDiagnosticsButton from "./SarahDiagnosticsButton";
import SarahFloatingAssistant from "../shell/SarahFloatingAssistant";
import { recordSarahDiagnostic } from "../../services/ai/sarahDiagnosticsJournal";

type Message = {
  role: "user" | "assistant";
  text: string;
  createdAt?: string;
  status?: "sending" | "sent" | "offline" | "running" | "waiting_confirmation" | "failed";
  queueId?: string;
  statusText?: string;
  archiveKey?: string;
  messageId?: string;
  messageType?: "text" | "audio";
  audioObjectPath?: string;
  audioMimeType?: string;
  audioDurationMs?: number;
};
type SarahTaskProgressView = { statusText: string; status: string; steps: Array<{ label: string; status: string }> };
type PendingBinAction = {
  id: string;
  correlationId: string;
  text: string;
  createdAt?: string;
  historySnapshot: { role: "user" | "assistant"; text: string }[];
  baseMessages: Message[];
  pendingAction?: SarahPendingBinAction;
};
const accountScopeIdentity = (accountId?: string | null, authUserId?: string) =>
  accountId ? `${accountId}:${authUserId || "unverified"}` : null;
const binErrorMessage = (code?: string): string => {
  if (code === "BIN_INVALID") return "رمز BIN غير صحيح. حاول مرة أخرى.";
  if (code === "BIN_VERIFICATION_UNAVAILABLE") return "تعذر التحقق من BIN الآن؛ لم تُنفذ العملية. حاول مرة أخرى بعد قليل.";
  return "";
};

const gazaDateKey = () => {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Gaza", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const part = (name: string) => parts.find((item) => item.type === name)?.value || "";
  return `${part("year")}-${part("month")}-${part("day")}`;
};
const gazaDateFromTimestamp = (value?: string) => {
  const date = value && Number.isFinite(Date.parse(value)) ? new Date(value) : new Date();
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Gaza", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const part = (name: string) => parts.find((item) => item.type === name)?.value || "";
  return `${part("year")}-${part("month")}-${part("day")}`;
};
const queueConversationDate = (record: Pick<SarahInputRecord, "conversationDate" | "createdAt">) =>
  record.conversationDate || gazaDateFromTimestamp(record.createdAt);
const dailyConversationTitle = (date: string) => new Intl.DateTimeFormat("ar", {
  timeZone: "Asia/Gaza", weekday: "long", day: "2-digit", month: "2-digit",
}).format(new Date(`${date}T12:00:00`));
const messageTime = (value?: string) => value
  ? new Intl.DateTimeFormat("ar", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Gaza" }).format(new Date(value))
  : "";

const formatAudioDuration = (durationMs?: number) => {
  const seconds = Math.max(0, Math.floor((durationMs || 0) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

const SarahAudioPlayer: React.FC<{ accountId: string; path: string; durationMs?: number }> = ({ accountId, path, durationMs }) => {
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => () => {
    if (audioUrl) URL.revokeObjectURL(audioUrl);
  }, [audioUrl]);
  const play = async () => {
    if (audioUrl || loading) return;
    setLoading(true);
    setFailed(false);
    try {
      const blob = await sarahVoiceService.download(accountId, path);
      setAudioUrl(URL.createObjectURL(blob));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };
  return (
    <div className="mt-2 flex min-w-0 items-center gap-2 rounded-xl border border-current/20 px-3 py-2">
      {audioUrl
        ? <audio controls autoPlay preload="none" src={audioUrl} className="h-9 min-w-0 max-w-full flex-1" />
        : <button type="button" onClick={() => void play()} disabled={loading} className="inline-flex items-center gap-2 text-xs font-semibold disabled:opacity-50">
            {loading ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            {failed ? "تعذر تحميل التسجيل — حاول مجدداً" : "تشغيل التسجيل"}
          </button>}
      {!audioUrl && <span className="ms-auto shrink-0 text-[10px] opacity-70">{formatAudioDuration(durationMs)}</span>}
    </div>
  );
};

const describePendingBinAction = (action?: SarahPendingBinAction) => {
  if (!action) return "عملية تتطلب تأكيدًا أمنيًا";
  const args = action.args;
  const amount = typeof args.amount_minor === "number" && Number.isSafeInteger(args.amount_minor)
    ? `₪${(args.amount_minor / 100).toFixed(2)}`
    : "";
  const customer = typeof args.name_hint === "string" && args.name_hint.trim()
    ? args.name_hint.trim()
    : typeof args.customer_code === "string" ? `رمز العميل ${args.customer_code}` : "العميل المحدد";
  if (action.name === "record_and_approve_customer_payment") return `تسجيل واعتماد دفعة نقدية ${amount} لـ${customer}`;
  if (action.name === "approve_payment_submission") return "اعتماد دفعة معلّقة";
  if (action.name === "adjust_customer_finances") return `تسوية مالية (${String(args.action || "غير محددة")}) ${amount} لـ${customer}`;
  if (action.name === "deliver_order_item") return "تسليم عنصر من طلب";
  if (action.name === "cancel_order_item" || action.name === "cancel_order") return "إلغاء طلب أو عنصر";
  if (action.name === "update_customer_protected_settings") return "تعديل إعدادات مالية محمية للعميل";
  if (action.name === "set_customer_active_status") return "تغيير حالة حساب العميل";
  if (action.name === "set_admin_permission") return "تغيير صلاحية أدمن";
  if (action.name === "suspend_admin") return "إيقاف حساب أدمن";
  if (action.name === "activate_admin") return "تفعيل حساب أدمن";
  return "عملية إدارية محمية";
};

export const SarahChatPage: React.FC<{ session: UserSession | null; onExit?: () => void }> = ({ session, onExit }) => {
  const { locale, dir } = useI18n();
  const [messages, setMessages] = useState<Message[]>([]);
  const [selectedDate, setSelectedDate] = useState(gazaDateKey);
  const [hydratedDate, setHydratedDate] = useState<string | null>(null);
  const [dailyConversations, setDailyConversations] = useState<import("../../application/ai/sarahConversationStore").SarahDailyConversation[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [showAllConversations, setShowAllConversations] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResultIndex, setSearchResultIndex] = useState(-1);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const [copyNotice, setCopyNotice] = useState("");
  const messageElementRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const messagesContainerRef = useRef<HTMLDivElement | null>(null);
  const lastObservedTodayRef = useRef(gazaDateKey());
  const [taskProgressByQueueId, setTaskProgressByQueueId] = useState<Record<string, SarahTaskProgressView>>({});
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const olderCursorRef = useRef<SarahConversationCursor | null>(null);
  const loadingOlderRef = useRef(false);
  const scrollRestoreRef = useRef<{ height: number; top: number } | null>(null);
  const stickToBottomRef = useRef(true);

  // Preserve the reader's viewport when older pages are prepended. Only follow
  // the newest message when the reader was already at the bottom.
  useLayoutEffect(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    const restore = scrollRestoreRef.current;
    if (restore) {
      container.scrollTop = restore.top + (container.scrollHeight - restore.height);
      scrollRestoreRef.current = null;
      return;
    }
    if (stickToBottomRef.current) container.scrollTop = container.scrollHeight;
  }, [messages, selectedDate, taskProgressByQueueId]);
  const [text, setText] = useState("");
  const [isRecording, setIsRecording] = useState(false);
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [audioDurationMs, setAudioDurationMs] = useState(0);
  const [waveformBars, setWaveformBars] = useState<number[]>(() => Array.from({ length: 34 }, () => 0.08));
  const [audioMimeType, setAudioMimeType] = useState("");
  const [audioUploading, setAudioUploading] = useState(false);
  const [uploadedAudioPath, setUploadedAudioPath] = useState<string | null>(null);
  const [voiceCallOpen, setVoiceCallOpen] = useState(false);
  const [voicePresenceState, setVoicePresenceState] = useState<SarahPresenceState>("idle");
  useEffect(() => {
    const accountId = session?.authUserId;
    if (!accountId) return;
    let active = true;
    setProviderReady(false);
    setProviderWarmupFailed(false);
    setBusyStatus("جارٍ تجهيز سارة والاتصال بالمزوّد...");
    recordSarahDiagnostic("connection", "SARAH_CHAT_OPENED", "Preparing authenticated session and warming chat and voice providers.");
    void Promise.all([sarahChatService.prepareSession(accountId), sarahVoiceService.warmup(accountId)]).then(() => {
      if (!active || session?.authUserId !== accountId) return;
      setProviderReady(true);
      setProviderWarmupFailed(false);
      setBusyStatus("سارة جاهزة لمساعدتك");
      recordSarahDiagnostic("connection", "SARAH_PROVIDERS_READY", "Chat and voice providers completed authenticated warmup.");
    }).catch((error) => {
      if (!active || session?.authUserId !== accountId) return;
      const code = error instanceof Error ? error.message.match(/^[A-Z][A-Z0-9_]{2,80}/)?.[0] || error.name : "PROVIDER_WARMUP_FAILED";
      setProviderWarmupFailed(true);
      setProviderReady(false);
      setBusyStatus("تعذر تجهيز اتصال سارة؛ أعد المحاولة قبل الإرسال.");
      recordSarahDiagnostic("connection", code, "Sarah provider warmup did not complete; first-message actions remain gated.");
    });
    return () => { active = false; };
  }, [session?.authUserId]);
  const initialLaunchHandledRef = useRef(false);
  useEffect(() => {
    if (initialLaunchHandledRef.current) return;
    initialLaunchHandledRef.current = true;
    const url = new URL(window.location.href);
    const initialDraft = url.searchParams.get("sarahDraft");
    const openVoice = url.searchParams.get("sarahVoice") === "1";
    if (initialDraft) setText((current) => current.trim() ? current.trimEnd() + "\n" + initialDraft : initialDraft);
    if (openVoice) setVoiceCallOpen(true);
    if (initialDraft || openVoice) {
      url.searchParams.delete("sarahDraft");
      url.searchParams.delete("sarahVoice");
      window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    }
  }, []);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordingStreamRef = useRef<MediaStream | null>(null);
  const recordingChunksRef = useRef<Blob[]>([]);
  const recordingStartedAtRef = useRef(0);
  const recordingStopTimerRef = useRef<number | null>(null);
  const waveformAnalyserRef = useRef<AnalyserNode | null>(null);
  const waveformAudioContextRef = useRef<AudioContext | null>(null);
  const waveformFrameRef = useRef<number | null>(null);
  const waveformLastUpdateRef = useRef(0);
  const cancelRecordingRef = useRef(false);
  const sendAfterRecordingRef = useRef(false);
  const cancelTranscriptionRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [providerReady, setProviderReady] = useState(false);
  const [providerWarmupFailed, setProviderWarmupFailed] = useState(false);
  const [busyStatus, setBusyStatus] = useState("جارٍ تجهيز سارة...");
  const [error, setErrorState] = useState("");
  const setError = (message: string) => {
    if (message) {
      const code = message.match(/^[A-Z][A-Z0-9_]{2,60}/)?.[0] || "SARAH_HANDLED_UI_ERROR";
      recordSarahDiagnostic("chat-ui", code);
    }
    setErrorState(message);
  };
  const [pending, setPending] = useState<SarahInputRecord[]>([]);
  const [pendingBinAction, setPendingBinAction] = useState<PendingBinAction | null>(null);
  const [binValue, setBinValue] = useState("");
  const [binError, setBinError] = useState("");
  const [hydratedAccount, setHydratedAccount] = useState<string | null>(null);
  const activeAccountId = session?.authUserId || null;
  const accountScopeRef = useRef(new SarahAccountOperationScope(accountScopeIdentity(session?.userId, session?.authUserId)));
  const conversationGenerationRef = useRef(0);

  useEffect(() => {
    const onQuickPrompt = (event: Event) => {
      const detail = (event as CustomEvent<{ draft?: string }>).detail;
      const draft = typeof detail?.draft === "string" ? detail.draft.trim() : "";
      if (draft) setText((current) => current.trim() ? current.trimEnd() + "\\n" + draft : draft);
    };
    const onOpenVoice = () => setVoiceCallOpen(true);
    window.addEventListener("sarah-quick-prompt", onQuickPrompt);
    window.addEventListener("sarah-open-voice", onOpenVoice);
    return () => {
      window.removeEventListener("sarah-quick-prompt", onQuickPrompt);
      window.removeEventListener("sarah-open-voice", onOpenVoice);
    };
  }, []);

  useEffect(() => {
    const onRuntimeError = (event: ErrorEvent) => {
      const errorName = event.error instanceof Error ? event.error.name : "RuntimeError";
      recordSarahDiagnostic("runtime", "SARAH_UNHANDLED_RUNTIME_ERROR", errorName);
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      const errorName = reason instanceof Error ? reason.name : typeof reason;
      recordSarahDiagnostic("runtime", "SARAH_UNHANDLED_PROMISE_REJECTION", errorName);
    };
    const onOffline = () => recordSarahDiagnostic("network", "NETWORK_OFFLINE", "Browser reported offline state");
    const onOnline = () => recordSarahDiagnostic("network", "NETWORK_ONLINE", "Browser reported online state");
    window.addEventListener("error", onRuntimeError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("error", onRuntimeError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  // Realtime is only a fast invalidation signal for this signed-in admin.
  // If delivery is missed, the database still checks live permissions on every
  // protected RPC; app focus also refreshes the authoritative profile.
  useEffect(() => {
    const authUserId = session?.authUserId || null;
    if (!authUserId) return;
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    void subscribeToOwnAdminPermissionEpoch(authUserId, (version) => {
      if (cancelled || !isCurrent(authUserId)) return;
      window.dispatchEvent(new CustomEvent("cp-admin-permissions-invalidated", {
        detail: { authUserId, version },
      }));
    }).then((stop) => {
      if (cancelled) stop();
      else {
        unsubscribe = stop;
        // Refresh once on entry too: permissions may have changed while Sarah
        // was closed, when there was intentionally no Realtime subscription.
        window.dispatchEvent(new CustomEvent("cp-admin-permissions-invalidated", {
          detail: { authUserId },
        }));
      }
    }).catch(() => {
      // Realtime is best-effort only. Do not poll or weaken server-side checks.
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [session?.authUserId, session?.userId]);


  // Immediately invalidate all asynchronous work from a previous account.
  useLayoutEffect(() => {
    accountScopeRef.current.switchTo(accountScopeIdentity(session?.userId, session?.authUserId));
    setMessages([]);
    setTaskProgressByQueueId({});
    setHasOlderMessages(false);
    setLoadingOlderMessages(false);
    loadingOlderRef.current = false;
    olderCursorRef.current = null;
    scrollRestoreRef.current = null;
    stickToBottomRef.current = true;
    setText("");
    cancelRecordingRef.current = true;
    sendAfterRecordingRef.current = false;
    cancelTranscriptionRef.current = true;
    if (recordingStopTimerRef.current) window.clearTimeout(recordingStopTimerRef.current);
    if (waveformFrameRef.current !== null) cancelAnimationFrame(waveformFrameRef.current);
    waveformFrameRef.current = null;
    waveformAnalyserRef.current = null;
    void waveformAudioContextRef.current?.close().catch(() => undefined);
    waveformAudioContextRef.current = null;
    if (recorderRef.current?.state === "recording") recorderRef.current.stop();
    else cancelRecordingRef.current = false;
    recordingStreamRef.current?.getTracks().forEach((track) => track.stop());
    recordingStreamRef.current = null;
    recorderRef.current = null;
    setWaveformBars(Array.from({ length: 34 }, () => 0.08));
    setIsRecording(false);
    setAudioBlob(null);
    setAudioDurationMs(0);
    setAudioMimeType("");
    setAudioUploading(false);
    setUploadedAudioPath(null);
    setVoiceCallOpen(false);
    setBusy(false);
    setBusyStatus("سارة جاهزة لمساعدتك");
    setError("");
    setPending([]);
    setPendingBinAction(null);
    setBinValue("");
    setBinError("");
    setHydratedAccount(null);
    setHydratedDate(null);
    setDailyConversations([]);
    setDrawerOpen(false);
    setSearchOpen(false);
    setSearchQuery("");
    setSearchResultIndex(-1);
    setCopiedMessageId(null);
    setCopyNotice("");
    messageElementRefs.current = {};
  }, [session?.userId, session?.authUserId]);

  useEffect(() => {
    const observeNewDay = () => {
      const today = gazaDateKey();
      if (today === lastObservedTodayRef.current) return;
      if (busy || pendingBinAction) return;
      lastObservedTodayRef.current = today;
      setMessages([]);
      setHydratedDate(null);
      setSelectedDate(today);
    };
    observeNewDay();
    window.addEventListener("focus", observeNewDay);
    document.addEventListener("visibilitychange", observeNewDay);
    return () => {
      window.removeEventListener("focus", observeNewDay);
      document.removeEventListener("visibilitychange", observeNewDay);
    };
  }, [busy, pendingBinAction]);

  const isCurrent = (accountId: string, operation?: number) => {
    if (!accountId || accountId !== session?.authUserId) return false;
    const identity = accountScopeIdentity(session?.userId, session?.authUserId);
    return operation === undefined
      ? accountScopeRef.current.isCurrentAccount(identity)
      : accountScopeRef.current.isCurrent({ accountId: identity || "", generation: operation });
  };

  useEffect(() => {
    const accountId = session?.authUserId || null;
    if (!accountId) return;
    const operation = accountScopeRef.current.generation;
    let cancelled = false;
    const hydrationStartedAt = performance.now();
    void sarahConversationStore.loadDaily(accountId, selectedDate, dailyConversationTitle(selectedDate)).then((snapshot) => {
      console.info("[SarahClientTiming]", { stage: "conversation_hydration", durationMs: Math.round(performance.now() - hydrationStartedAt), messageCount: snapshot.messages.length });
      if (!cancelled && isCurrent(accountId, operation)) {
        conversationGenerationRef.current = snapshot.generation;
        setMessages(snapshot.messages);
        setHasOlderMessages(Boolean(snapshot.hasMore));
        olderCursorRef.current = snapshot.cursor || null;
        stickToBottomRef.current = true;
        setHydratedAccount(accountId);
        setHydratedDate(selectedDate);
        void sarahConversationStore.listDaily(accountId).then(setDailyConversations).catch(() => undefined);
      }
    }).catch((err) => {
      if (!cancelled && isCurrent(accountId, operation)) setError(err instanceof Error ? err.message : "CONVERSATION_LOAD_FAILED");
    });
    return () => { cancelled = true; };
  }, [session?.userId, session?.authUserId, selectedDate]);

  useEffect(() => {
    const accountId = session?.authUserId || null;
    if (!accountId || hydratedAccount !== accountId || hydratedDate !== selectedDate) return;
    return sarahConversationStore.subscribeToClear((notice) => {
      if (notice.accountId !== accountId || (notice.date && notice.date !== selectedDate) || !isCurrent(accountId)) return;
      void sarahConversationStore.loadDaily(accountId, selectedDate, dailyConversationTitle(selectedDate)).then((snapshot) => {
        if (isCurrent(accountId) && snapshot.generation >= conversationGenerationRef.current) {
          conversationGenerationRef.current = snapshot.generation;
          setMessages(snapshot.messages);
          setHasOlderMessages(Boolean(snapshot.hasMore));
          olderCursorRef.current = snapshot.cursor || null;
          stickToBottomRef.current = true;
          setHydratedDate(selectedDate);
        }
      }).catch((err) => {
        if (isCurrent(accountId)) setError(err instanceof Error ? err.message : "CONVERSATION_SYNC_FAILED");
      });
    });
  }, [session?.userId, session?.authUserId, hydratedAccount, hydratedDate, selectedDate]);

  useEffect(() => {
    const accountId = session?.authUserId || null;
    if (!accountId || hydratedAccount !== accountId || hydratedDate !== selectedDate || !isCurrent(accountId) || busy) return;
    void sarahConversationStore.saveDaily(accountId, selectedDate, messages, conversationGenerationRef.current, dailyConversationTitle(selectedDate)).catch((err) => {
      if (isCurrent(accountId)) setError(err instanceof Error ? err.message : "CONVERSATION_SAVE_FAILED");
    });
  }, [messages, session?.userId, session?.authUserId, hydratedAccount, hydratedDate, selectedDate, busy]);

  const refreshQueue = async (accountId: string, operation?: number) => {
    if (!isCurrent(accountId, operation)) return;
    try {
      try { await sarahInputQueue.pruneCompleted(accountId, 30); } catch { /* Retention failure must not block queue visibility. */ }
      if (!isCurrent(accountId, operation)) return;
      await sarahInputQueue.recoverInterruptedUploads(accountId);
      const rows = await sarahInputQueue.list(accountId);
      if (isCurrent(accountId, operation)) setPending(rows);
    } catch (err) {
      if (isCurrent(accountId, operation)) setError(err instanceof Error ? err.message : "QUEUE_UNAVAILABLE");
    }
  };
  useEffect(() => {
    const accountId = session?.authUserId || null;
    if (!accountId) return;
    const operation = accountScopeRef.current.generation;
    void refreshQueue(accountId, operation);
  }, [session?.userId, session?.authUserId]);

  useEffect(() => {
    if (!activeAccountId || hydratedAccount !== activeAccountId || !pending.length) return;
    const missing = pending.filter((item) =>
      item.actorAccountId === activeAccountId
      && queueConversationDate(item) === selectedDate
      && item.state !== "COMPLETED"
      && Boolean(item.text)
      && Array.isArray(item.historySnapshot)
      && !messages.some((message) => message.queueId === item.id)
    );
    if (!missing.length) return;
    const recoveredMessages: Message[] = [
      ...messages,
      ...missing.map((item) => ({
        role: "user" as const,
        text: item.text || "",
        createdAt: item.createdAt,
        queueId: item.id,
        status: item.state === "QUEUED_OFFLINE" ? "offline" as const
          : item.state === "WAITING_FOR_CONFIRMATION" ? "waiting_confirmation" as const
          : item.state === "UPLOADING" || item.state === "SENT_TO_AI" || item.state === "READY_TO_SEND" ? "running" as const
          : "failed" as const,
        statusText: item.state === "QUEUED_OFFLINE" ? "بانتظار عودة الاتصال"
          : item.state === "WAITING_FOR_CONFIRMATION" ? "بانتظار التأكيد الأمني"
          : item.state === "UPLOADING" || item.state === "SENT_TO_AI" || item.state === "READY_TO_SEND" ? "استعادة المهمة من آخر نقطة محفوظة"
          : "توقفت المهمة؛ يمكنك إعادة المحاولة",
      })),
    ];
    setMessages(recoveredMessages);
    void sarahConversationStore.saveDaily(activeAccountId, selectedDate, recoveredMessages, conversationGenerationRef.current, dailyConversationTitle(selectedDate)).catch(() => undefined);
  }, [activeAccountId, hydratedAccount, pending, messages, selectedDate]);

  useEffect(() => {
    if (!activeAccountId || hydratedAccount !== activeAccountId || pendingBinAction) return;
    let cancelled = false;
    const restorePendingConfirmation = async () => {
      try {
        // Never resurrect a PIN prompt from a stale React snapshot. IndexedDB is
        // the source of truth because the protected action may already be done.
        const rows = await sarahInputQueue.list(activeAccountId);
        if (cancelled || !isCurrent(activeAccountId) || pendingBinAction) return;
        const record = rows.find((item) =>
          isPendingBinConfirmationRecord(item, activeAccountId)
          && (item.conversationDate || gazaDateKey()) === selectedDate
        );
        if (!record?.text || !record.pendingBinAction) return;
        const baseMessages = messages;
        const historySnapshot = record.historySnapshot?.slice(-20) || buildSarahHistorySnapshot(baseMessages);
        if (!record.historySnapshot && historySnapshot.at(-1)?.role === "user" && historySnapshot.at(-1)?.text === record.text) historySnapshot.pop();
        setPendingBinAction({
          id: record.id,
          correlationId: record.correlationId,
          text: record.text,
          createdAt: record.createdAt,
          historySnapshot,
          baseMessages,
          pendingAction: record.pendingBinAction,
        });
        setBinValue("");
        setBinError("");
      } catch {
        // Queue refresh reports storage failures; never synthesize a PIN prompt.
      }
    };
    void restorePendingConfirmation();
    return () => { cancelled = true; };
  }, [activeAccountId, hydratedAccount, pendingBinAction, messages, selectedDate]);

  const canUse = Boolean(session && (session.role === "SUPER_ADMIN" || session.permissions.includes("ai:use")));
  const canManageSync = Boolean(session && (session.role === "SUPER_ADMIN" || session.permissions.includes("sync:manage")));

  const collectLocalSyncContext = async (): Promise<SarahLocalSyncContext | undefined> => {
    if (!canManageSync) return undefined;
    try {
      const [outbox, history, syncState] = await Promise.all([
        localDb.listOutbox(),
        localDb.listHistory(),
        localDb.getSyncState("global"),
      ]);
      const recentErrorClasses = [...history]
        .sort((a, b) => new Date(b.updatedAt || b.createdAt || 0).getTime() - new Date(a.updatedAt || a.createdAt || 0).getTime())
        .filter((record) => Boolean(record.errorClass))
        .slice(0, 5)
        .map((record) => String(record.errorClass || "UNKNOWN").toUpperCase().replace(/[^A-Z_]/g, "").slice(0, 32) || "UNKNOWN");
      return {
        online: typeof navigator !== "undefined" ? navigator.onLine : false,
        pendingCount: outbox.filter((record) => record.status === "pending" || record.status === "syncing").length,
        blockedCount: outbox.filter((record) => record.status === "blocked").length,
        failedCount: outbox.filter((record) => record.status === "rejected" || record.status === "conflict").length,
        binRequiredCount: outbox.filter(isBinRequiredOutboxCommand).length,
        lastPulledAt: typeof syncState?.lastPulledAt === "string" ? syncState.lastPulledAt : null,
        recentErrorClasses,
      };
    } catch {
      return undefined;
    }
  };


  const capabilityLabels: Record<string, string> = {
    lookup_customers: "البحث عن العميل",
    list_customers_with_phone: "جلب أرقام هواتف العملاء",
    send_sms: "إرسال رسالة نصية",
    get_customer_profile: "قراءة ملف العميل",
    lookup_customer_accounts: "البحث عن حساب العميل",
    set_customer_active_status: "تغيير حالة حساب العميل",
    update_customer_profile: "تعديل بيانات العميل",
    update_customer_protected_settings: "تعديل إعدادات العميل المحمية",
    create_device_type: "إضافة نوع جهاز",
    update_device_type: "تعديل نوع جهاز",
    retire_device_type: "إيقاف نوع جهاز",
    create_customer: "إضافة عميل جديد",
    get_device_catalog: "قراءة قائمة الأجهزة والأسعار",
    get_financial_summary: "قراءة الملخص المالي",
    list_pending_payments: "قراءة الدفعات المعلّقة",
    record_and_approve_customer_payment: "تسجيل واعتماد الدفعة",
    approve_payment_submission: "اعتماد دفعة معلّقة",
    reject_payment_submission: "رفض دفعة معلّقة",
    adjust_customer_finances: "تنفيذ التسوية المالية",
    list_customers_above_debt_threshold: "البحث عن العملاء المتجاوزين حد الدين",
    get_customer_financial_summary: "قراءة ملخص العميل المالي",
    get_customer_financial_history: "قراءة السجل المالي للعميل",
    audit_customer_payment_allocations: "تدقيق توزيع الدفعات",
    repair_customer_payment_allocations: "إصلاح توزيع الدفعات",
    get_business_day_orders: "قراءة طلبات اليوم",
    renumber_day_orders: "إعادة ترتيب طلبات اليوم",
    get_customer_orders: "قراءة طلبات العميل",
    create_order_with_items: "إنشاء الطلب وعناصره",
    add_item_to_existing_order: "إضافة عنصر إلى طلب قائم",
    deliver_order_item: "تسليم عنصر من الطلب",
    cancel_order_item: "إلغاء عنصر من الطلب",
    cancel_order: "إلغاء الطلب",
    list_customer_history_requests: "قراءة طلبات سجل العملاء",
    review_customer_history_request: "مراجعة طلب سجل عميل",
    get_customer_goal_proposal: "قراءة مقترح الهدف",
    create_customer_goal: "إنشاء هدف للعميل",
    approve_goal_request: "اعتماد طلب هدف",
    reject_goal_request: "رفض طلب هدف",
    update_customer_goal: "تعديل هدف العميل",
    cancel_customer_goal: "إلغاء هدف العميل",
    review_goal_cancellation: "مراجعة إلغاء هدف",
    list_subordinate_admins: "قراءة حسابات الإداريين",
    get_admin_custom_permissions: "قراءة صلاحيات الإداري",
    get_admin_audit_logs: "قراءة سجل تدقيق الإداري",
    set_admin_permission: "تعديل صلاحية إداري",
    suspend_admin: "إيقاف حساب إداري",
    activate_admin: "تفعيل حساب إداري",
    get_business_hours_settings: "قراءة ساعات العمل",
    update_business_hours_settings: "تعديل ساعات العمل",
    get_jawwal_pay_recipient: "قراءة بيانات جوال باي",
    update_jawwal_pay_recipient: "تعديل بيانات جوال باي",
    get_local_sync_status: "فحص حالة المزامنة",
    request_manual_sync: "تنفيذ المزامنة اليدوية",
    get_sarah_ai_provider_settings: "قراءة إعدادات الذكاء الاصطناعي",
    update_sarah_ai_provider_settings: "تعديل إعدادات الذكاء الاصطناعي",
    test_sarah_ai_provider_connection: "فحص اتصال Gemini",
    clear_sarah_ai_provider_settings: "تعطيل إعدادات مزود الذكاء الاصطناعي",
    get_goals_overview: "قراءة الأهداف وطلباتها",
  };
  const progressPhaseLabels: Record<string, string> = {
    INITIAL: "سارة تستقبل طلبك وتجهّز المهمة",
    MODEL_THINKING: "سارة تفكر وتحلل طلبك",
    MODEL_RESPONSE: "سارة تراجع رد النموذج",
    MODEL_CONTINUATION: "سارة تراجع نتائج الخطوات وتحدد الخطوة التالية",
    PLAN_READY: "سارة جهّزت خطوات سارة",
    EXECUTING_TOOLS: "سارة تنفّذ الخطوات التالية",
    PROVIDER_RETRY: "جاري إعادة الاتصال بمزود الذكاء الاصطناعي",
    WAITING_CONFIRMATION: "المهمة تنتظر التأكيد الأمني",
    LOCAL_SYNC_HANDOFF: "المهمة تنتظر إكمال المزامنة على الجهاز",
    INTERRUPTED: "انقطع تنفيذ المهمة؛ أتحقق من آخر حالة محفوظة",
    FAILED: "توقفت المهمة بسبب خطأ",
    COMPLETED: "اكتمل التنفيذ",
  };
  const applyTaskProgress = (queueId: string, progress: SarahTaskProgress) => {
    const phase = progress.phase.toUpperCase();
    const taskStatus = progress.status.toUpperCase();
    const currentLabel = progress.currentCapability
      ? capabilityLabels[progress.currentCapability] || "تنفيذ خطوة من المهمة"
      : progressPhaseLabels[phase] || "سارة تعمل على طلبك";
    const updatedAt = progress.updatedAt ? Date.parse(progress.updatedAt) : NaN;
    const stale = Number.isFinite(updatedAt) && Date.now() - updatedAt > 30_000
      && taskStatus === "RUNNING";
    const statusText = taskStatus === "FAILED"
      ? currentLabel + (progress.failureCode ? " — " + progress.failureCode : "")
      : stale
        ? currentLabel + " — آخر تحديث محفوظ منذ أكثر من 30 ثانية"
        : currentLabel;
    const progressSteps = progress.steps.map((step) => ({
      label: capabilityLabels[step.capability] || "خطوة تنفيذ",
      status: step.status,
    }));
    const messageStatus = taskStatus === "FAILED"
      ? "failed"
      : taskStatus === "WAITING_CONFIRMATION"
        ? "waiting_confirmation"
        : taskStatus === "COMPLETED" ? "sent" : "running";
    setBusyStatus(statusText);
    setTaskProgressByQueueId((previous) => ({
      ...previous,
      [queueId]: { statusText, status: taskStatus, steps: progressSteps },
    }));
    // Progress is separate presentation state, not part of the user's message.
    setMessages((previous) => previous.map((item) => item.queueId === queueId
      ? { ...item, status: messageStatus, statusText: undefined }
      : item));
  };

  const sendWithLocalActions = async (
    message: string,
    accountId: string,
    history: Message[],
    correlationId: string,
    bin?: string,
    confirmationAction?: SarahPendingBinAction,
    resumeTask = false,
    onAccepted?: () => void,
    onProgress?: () => Promise<void>,
    onTaskProgress?: (progress: SarahTaskProgress) => void,
  ) => {
    const progressController = new AbortController();
    let realtimeReady = false;
    let realtimeClosed = false;
    let unsubscribeRealtime: () => void = () => undefined;
    const realtimeSetup = sarahChatService.subscribeToProgress(accountId, correlationId, (progress) => {
      if (!progressController.signal.aborted) onTaskProgress?.(progress);
    }).then((subscription) => {
      if (realtimeClosed) {
        subscription.unsubscribe();
        return;
      }
      unsubscribeRealtime = subscription.unsubscribe;
      void subscription.ready.then((ready) => { realtimeReady = ready; });
    }).catch(() => undefined);
    const progressLoop = (async () => {
      // Let the initial send create its durable task row before the first poll.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 700);
        progressController.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      while (!progressController.signal.aborted) {
        try {
          const progress = await sarahChatService.getProgress(accountId, correlationId, progressController.signal);
          if (progress && !progressController.signal.aborted) onTaskProgress?.(progress);
        } catch (progressError) {
          // Progress-read failures never interrupt the durable task, but they
          // must remain visible in the local developer diagnostics.
          if (!progressController.signal.aborted) {
            const errorName = progressError instanceof Error ? progressError.name : "UNKNOWN";
            const errorCode = progressError instanceof Error
              ? progressError.message.match(/^AI_PROGRESS_[A-Z0-9_]+/)?.[0] || "AI_PROGRESS_READ_FAILED"
              : "AI_PROGRESS_READ_FAILED";
            recordSarahDiagnostic("task-progress", errorCode, `${errorName} requestId=${correlationId}`);
            console.warn("[SarahClientTiming]", { requestId: correlationId, stage: "task_progress_read_failure", errorName, errorCode });
          }
        }
        if (progressController.signal.aborted) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, realtimeReady ? 5000 : 2000);
          progressController.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
      }
    })();
    try {
    const localSyncStartedAt = performance.now();
    const localSyncContext = await collectLocalSyncContext();
    const localSyncDurationMs = Math.round(performance.now() - localSyncStartedAt);
    console.info("[SarahClientTiming]", { requestId: correlationId, stage: "local_sync_context", durationMs: localSyncDurationMs, included: Boolean(localSyncContext) });
    if (localSyncDurationMs >= 500) recordSarahDiagnostic("timing", "SARAH_TIMING_LOCAL_SYNC_CONTEXT", `durationMs=${localSyncDurationMs}`);
    let continuationContext: { localSyncContext?: SarahLocalSyncContext; localSyncActionResult?: SarahLocalSyncActionResult; localSmsActionResult?: { actionRequestId: string; submitted: boolean; parts?: number; subscriptionId?: number; errorCode?: string } } =
      localSyncContext ? { localSyncContext } : {};
    let response = await sarahChatService.send(
      message,
      accountId,
      history,
      correlationId,
      bin,
      Object.keys(continuationContext).length ? continuationContext : undefined,
      confirmationAction,
      resumeTask,
    );
    if (response.requiresLocalSync && response.localSyncAction === "manual_sync") {
      if (!canManageSync) throw new Error("SYNC_MANAGE_PERMISSION_REQUIRED");
      if (!isCurrent(accountId)) throw new Error("ACCOUNT_CHANGED");
      let localSyncActionResult: SarahLocalSyncActionResult;
      try {
        // Recheck the live database permission immediately before touching the
        // device-local outbox; the cached session permission is only a UI hint.
        const permissionCheck = await invokeSupabaseRpc<Record<string, unknown>>("begin_sync_bootstrap");
        if (permissionCheck.error || typeof permissionCheck.data?.admin_id !== "string") {
          throw new Error("SYNC_MANAGE_PERMISSION_REQUIRED");
        }
        if (!isCurrent(accountId)) throw new Error("ACCOUNT_CHANGED");
        const result = await globalSyncBridge.requestManualSync();
        localSyncActionResult = {
          action: "manual_sync",
          success: true,
          pushed: result.pushed,
          pulled: result.pulled,
        };
      } catch (syncError) {
        const message = syncError instanceof Error ? syncError.message : "";
        localSyncActionResult = {
          action: "manual_sync",
          success: false,
          pushed: 0,
          pulled: 0,
          errorCode: typeof navigator !== "undefined" && !navigator.onLine
            ? "NETWORK_OFFLINE"
            : /already in progress/i.test(message)
            ? "SYNC_ALREADY_IN_PROGRESS"
            : "SYNC_FAILED",
        };
      }
      const refreshedContext = await collectLocalSyncContext();
      continuationContext = { localSyncContext: refreshedContext, localSyncActionResult };
      response = await sarahChatService.send(
        message,
        accountId,
        history,
        correlationId,
        bin,
        continuationContext,
        confirmationAction,
        resumeTask,
      );
      if (response.requiresLocalSync) throw new Error("LOCAL_SYNC_HANDOFF_LOOP");
    }
    if (response.requiresLocalSms && response.localSmsAction) {
      if (!isCurrent(accountId)) throw new Error("ACCOUNT_CHANGED");
      const action = response.localSmsAction;
      const phone = typeof action.args.phone === "string" ? action.args.phone.trim() : "";
      const messageText = typeof action.args.message === "string" ? action.args.message : "";
      if (!phone || !messageText.trim()) throw new Error("SMS_ACTION_ARGUMENTS_INVALID");
      const permission = await invokeSupabaseRpc<Record<string, unknown>>("sarah_ai_get_chat_access_context", {
        p_cached_permissions_version: null,
      });
      const livePermissions = Array.isArray(permission.data?.permissions) ? permission.data.permissions as string[] : [];
      const liveRole = String(permission.data?.role || "").trim().toUpperCase().replace(/\s+/g, "_");
      if (permission.error || (liveRole !== "SUPER_ADMIN" && !livePermissions.includes("customers:send-sms"))) {
        throw new Error("SMS_PERMISSION_REQUIRED");
      }
      if (!isCurrent(accountId)) throw new Error("ACCOUNT_CHANGED");
      const storageKey = `cp-sarah-sms:${action.actionRequestId}`;
      let cached: { state?: string; parts?: number; subscriptionId?: number } | null = null;
      try { cached = JSON.parse(localStorage.getItem(storageKey) || "null"); } catch { cached = null; }
      let localSmsActionResult: { actionRequestId: string; submitted: boolean; parts?: number; subscriptionId?: number; errorCode?: string } = { actionRequestId: action.actionRequestId, submitted: false, errorCode: "SMS_SUBMISSION_FAILED" };
      if (cached?.state === "submitted") {
        localSmsActionResult = { actionRequestId: action.actionRequestId, submitted: true, parts: cached.parts, subscriptionId: cached.subscriptionId };
      } else if (cached?.state === "started") {
        // A crash after invoking Android but before recording its result is uncertain.
        // Never resend automatically: that could duplicate a billable SMS.
        localSmsActionResult = { actionRequestId: action.actionRequestId, submitted: false, errorCode: "SMS_SUBMISSION_UNCERTAIN" };
      } else {
        let claimStored = false;
        try {
          // Persist the in-flight claim before crossing the native boundary. If
          // storage is unavailable, do not send because retries could duplicate.
          localStorage.setItem(storageKey, JSON.stringify({ state: "started", at: new Date().toISOString() }));
          claimStored = true;
        } catch {
          localSmsActionResult = { actionRequestId: action.actionRequestId, submitted: false, errorCode: "SMS_IDEMPOTENCY_STORAGE_UNAVAILABLE" };
        }
        if (claimStored) {
          try {
            const nativeResult = await sendSmsUsingSystemDefaultSim(phone, messageText);
            localSmsActionResult = { actionRequestId: action.actionRequestId, submitted: true, parts: nativeResult.parts, subscriptionId: nativeResult.subscriptionId };
            // If this write fails after Android accepted the SMS, keep the
            // durable "started" marker. A later retry will be uncertain, never resend.
            try {
              localStorage.setItem(storageKey, JSON.stringify({ state: "submitted", parts: nativeResult.parts, subscriptionId: nativeResult.subscriptionId, at: new Date().toISOString() }));
            } catch { /* preserve the started marker to prevent duplicate sends */ }
          } catch (smsError) {
            localSmsActionResult = { actionRequestId: action.actionRequestId, submitted: false, errorCode: smsError instanceof Error ? smsError.message.slice(0, 80) : "SMS_SUBMISSION_FAILED" };
            try { localStorage.setItem(storageKey, JSON.stringify({ state: "failed", at: new Date().toISOString() })); } catch { /* best effort */ }
          }
        }
      }
      continuationContext = { ...continuationContext, localSmsActionResult };
      response = await sarahChatService.send(
        message, accountId, history, correlationId, bin, continuationContext, action, false,
      );
      if (response.requiresLocalSms) throw new Error("LOCAL_SMS_HANDOFF_LOOP");
    }
    if (isCurrent(accountId)) onAccepted?.();
    while (response.taskPending) {
      if (!isCurrent(accountId)) throw new Error("ACCOUNT_CHANGED");
      if (typeof navigator !== "undefined" && !navigator.onLine) throw new Error("AI_SETTINGS_NETWORK_ERROR");
      try { await onProgress?.(); } catch { /* Lease renewal must not discard the durable task. */ }
      await new Promise((resolve) => setTimeout(resolve, response.retryAfterMs || 900));
      response = await sarahChatService.send(
        message,
        accountId,
        history,
        correlationId,
        undefined,
        continuationContext,
        undefined,
        true,
      );
    }
    return response;
    } finally {
      progressController.abort();
      await progressLoop.catch(() => undefined);
      realtimeClosed = true;
      unsubscribeRealtime();
      void realtimeSetup;
    }
  };

  const clearWaveformResources = () => {
    if (waveformFrameRef.current !== null) cancelAnimationFrame(waveformFrameRef.current);
    waveformFrameRef.current = null;
    waveformAnalyserRef.current = null;
    const context = waveformAudioContextRef.current;
    waveformAudioContextRef.current = null;
    if (context && context.state !== "closed") void context.close().catch(() => undefined);
    setWaveformBars(Array.from({ length: 34 }, () => 0.08));
  };

  const discardAudioDraft = async (deleteUploaded = true) => {
    const accountId = session?.authUserId || null;
    const recorder = recorderRef.current;
    const wasRecording = Boolean(recorder && recorder.state === "recording");
    cancelRecordingRef.current = true;
    sendAfterRecordingRef.current = false;
    cancelTranscriptionRef.current = true;
    if (recordingStopTimerRef.current) window.clearTimeout(recordingStopTimerRef.current);
    if (wasRecording) recorder?.stop();
    else cancelRecordingRef.current = false;
    recordingStreamRef.current?.getTracks().forEach((track) => track.stop());
    recordingStreamRef.current = null;
    recorderRef.current = null;
    clearWaveformResources();
    if (deleteUploaded && uploadedAudioPath && accountId) {
      await sarahVoiceService.remove(accountId, [uploadedAudioPath]).catch(() => undefined);
    }
    setIsRecording(false);
    setAudioBlob(null);
    setAudioDurationMs(0);
    setAudioMimeType("");
    setUploadedAudioPath(null);
    recordingChunksRef.current = [];
  };

  const stopAudioRecording = () => {
    const recorder = recorderRef.current;
    if (recordingStopTimerRef.current) window.clearTimeout(recordingStopTimerRef.current);
    recordingStopTimerRef.current = null;
    if (recorder && recorder.state === "recording") recorder.stop();
  };

  const startAudioRecording = async () => {
    const accountId = session?.authUserId || null;
    if (!accountId || !providerReady || busy || audioUploading || isRecording || audioBlob || hydratedAccount !== accountId
      || hydratedDate !== selectedDate || pendingBinAction) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError("تسجيل الصوت غير مدعوم في هذا المتصفح. جرّب متصفحاً أحدث أو استخدم الكتابة.");
      return;
    }
    setError("");
    cancelRecordingRef.current = false;
    cancelTranscriptionRef.current = false;
    sendAfterRecordingRef.current = false;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const preferred = ["audio/mp4", "audio/webm;codecs=opus", "audio/ogg;codecs=opus"];
      const mimeType = preferred.find((item) => MediaRecorder.isTypeSupported(item));
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recordingStreamRef.current = stream;
      recordingChunksRef.current = [];
      recordingStartedAtRef.current = Date.now();
      try {
        if (typeof window.AudioContext !== "undefined") {
          const context = new window.AudioContext();
          await context.resume().catch(() => undefined);
          const source = context.createMediaStreamSource(stream);
          const analyser = context.createAnalyser();
          analyser.fftSize = 128;
          analyser.smoothingTimeConstant = 0.78;
          source.connect(analyser);
          waveformAudioContextRef.current = context;
          waveformAnalyserRef.current = analyser;
          waveformLastUpdateRef.current = 0;
          const samples = new Uint8Array(analyser.frequencyBinCount);
          const updateWaveform = (timestamp: number) => {
            if (!waveformAnalyserRef.current) return;
            if (timestamp - waveformLastUpdateRef.current >= 70) {
              analyser.getByteFrequencyData(samples);
              const bars = Array.from({ length: 34 }, (_, index) => {
                const startIndex = Math.floor(index * samples.length / 34);
                const endIndex = Math.max(startIndex + 1, Math.floor((index + 1) * samples.length / 34));
                let total = 0;
                for (let sample = startIndex; sample < endIndex; sample++) total += samples[sample] || 0;
                return Math.max(0.08, Math.min(1, (total / (endIndex - startIndex)) / 145));
              });
              setWaveformBars(bars);
              waveformLastUpdateRef.current = timestamp;
            }
            waveformFrameRef.current = requestAnimationFrame(updateWaveform);
          };
          waveformFrameRef.current = requestAnimationFrame(updateWaveform);
        }
      } catch {
        // Recording remains available if this WebView cannot expose AudioContext.
        clearWaveformResources();
      }
      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) recordingChunksRef.current.push(event.data);
      };
      recorder.onerror = () => {
        setError("حدث خطأ أثناء تسجيل الصوت. تأكد من إذن المايك وحاول مرة أخرى.");
        setIsRecording(false);
        stream.getTracks().forEach((track) => track.stop());
        recordingStreamRef.current = null;
        clearWaveformResources();
      };
      recorder.onstop = () => {
        if (recordingStopTimerRef.current) window.clearTimeout(recordingStopTimerRef.current);
        recordingStopTimerRef.current = null;
        const shouldSend = sendAfterRecordingRef.current;
        sendAfterRecordingRef.current = false;
        const wasCancelled = cancelRecordingRef.current;
        cancelRecordingRef.current = false;
        const elapsed = Math.max(1, Math.min(120000, Date.now() - recordingStartedAtRef.current));
        const actualMime = (recorder.mimeType || recordingChunksRef.current[0]?.type || "audio/webm").split(";")[0].toLowerCase();
        const blob = new Blob(recordingChunksRef.current, { type: actualMime });
        stream.getTracks().forEach((track) => track.stop());
        recordingStreamRef.current = null;
        recorderRef.current = null;
        clearWaveformResources();
        setIsRecording(false);
        if (wasCancelled) {
          recordingChunksRef.current = [];
          return;
        }
        if (!blob.size) {
          setError("التسجيل فارغ. حاول تسجيل الرسالة مرة أخرى.");
          return;
        }
        if (blob.size > 8 * 1024 * 1024) {
          setError("حجم التسجيل أكبر من الحد المسموح (8 ميغابايت). سجّل رسالة أقصر.");
          return;
        }
        setAudioBlob(blob);
        setAudioDurationMs(elapsed);
        setAudioMimeType(actualMime);
        void sendAudioMessage(blob, elapsed, actualMime, shouldSend);
      };
      recorderRef.current = recorder;
      recorder.start(250);
      setIsRecording(true);
      recordingStopTimerRef.current = window.setTimeout(() => {
        if (recorder.state === "recording") recorder.stop();
      }, 120000);
    } catch (recordError) {
      recordSarahDiagnostic("voice-recording", recordError instanceof Error ? recordError.name : "RECORDING_START_FAILED");
      recordingStreamRef.current?.getTracks().forEach((track) => track.stop());
      recordingStreamRef.current = null;
      recorderRef.current = null;
      clearWaveformResources();
      setIsRecording(false);
      const name = recordError instanceof DOMException ? recordError.name : "";
      setError(name === "NotAllowedError" || name === "SecurityError"
        ? "لم يُسمح بالوصول إلى المايك. فعّل إذن المايك للموقع ثم حاول مرة أخرى."
        : "تعذر تشغيل المايك على هذا الجهاز.");
    }
  };

  const sendAudioMessage = async (
    blobOverride?: Blob,
    durationOverride?: number,
    mimeOverride?: string,
    sendAfterTranscription = false,
  ) => {
    const accountId = session?.authUserId || null;
    const blob = blobOverride || audioBlob;
    if (!blob || !accountId || !providerReady || busy || audioUploading || isRecording || !navigator.onLine
      || hydratedAccount !== accountId || hydratedDate !== selectedDate || !isCurrent(accountId)) {
      if (!navigator.onLine) setError("يلزم اتصال بالإنترنت لتحويل التسجيل إلى نص. أبقِ الصفحة مفتوحة حتى يعود الاتصال.");
      return;
    }
    const durationMs = durationOverride ?? audioDurationMs;
    const mimeType = mimeOverride || audioMimeType || blob.type.split(";")[0] || "audio/webm";
    setAudioUploading(true);
    cancelTranscriptionRef.current = false;
    setError("");
    setBusyStatus("جارٍ تحويل التسجيل إلى نص...");
    let path = uploadedAudioPath;
    try {
      if (!path) {
        const uploaded = await sarahVoiceService.upload(accountId, selectedDate, blob, durationMs);
        if (!isCurrent(accountId)) return;
        path = uploaded.path;
        setUploadedAudioPath(path);
      }
      const transcript = await sarahVoiceService.transcribe(accountId, path, mimeType);
      if (!isCurrent(accountId)) return;
      if (cancelTranscriptionRef.current) {
        await sarahVoiceService.remove(accountId, [path]).catch(() => undefined);
        setAudioBlob(null);
        setAudioDurationMs(0);
        setAudioMimeType("");
        setUploadedAudioPath(null);
        return;
      }
      if (busy || pendingBinAction || (sendAfterTranscription && !canUse) || hydratedDate !== selectedDate || hydratedAccount !== accountId) {
        setText(transcript);
        setError("سارة مشغولة أو تغيّرت صلاحية الحساب أو اليوم المحدد. وضعت النص في خانة الكتابة حتى لا تفقده.");
        return;
      }
      setAudioBlob(null);
      setAudioDurationMs(0);
      setAudioMimeType("");
      setUploadedAudioPath(null);
      recordingChunksRef.current = [];
      await sarahVoiceService.remove(accountId, [path]).catch(() => undefined);
      if (sendAfterTranscription) {
        const combined = text.trim() ? `${text.trimEnd()}\n${transcript}` : transcript;
        setText(combined);
        await send(combined, undefined, undefined, true);
      } else {
        setText((current) => current.trim() ? current.trimEnd() + "\n" + transcript : transcript);
      }
    } catch (audioError) {
      recordSarahDiagnostic("voice-dictation", audioError instanceof Error ? audioError.name : "TRANSCRIPTION_FAILED");
      if (isCurrent(accountId)) {
        const code = audioError instanceof Error ? audioError.message : "";
        setError(code === "AUDIO_TRANSCRIPTION_EMPTY"
          ? "لم أستطع تمييز كلام واضح في التسجيل. بقي التسجيل هنا؛ جرّب إعادة التحويل أو سجّل رسالة جديدة."
          : code === "GEMINI_QUOTA_OR_RATE_LIMIT"
            ? "وصلنا إلى حد طلبات تحويل الصوت مؤقتاً. التسجيل محفوظ؛ حاول بعد قليل."
            : "تعذر تحويل التسجيل إلى نص. التسجيل ما زال محفوظاً هنا ويمكنك إعادة المحاولة.");
      }
    } finally {
      setAudioUploading(false);
      if (isCurrent(accountId)) setBusyStatus("سارة جاهزة لمساعدتك");
    }
  };

  useEffect(() => () => {
    cancelRecordingRef.current = true;
    sendAfterRecordingRef.current = false;
    cancelTranscriptionRef.current = true;
    if (recordingStopTimerRef.current) window.clearTimeout(recordingStopTimerRef.current);
    const recorder = recorderRef.current;
    if (recorder && recorder.state === "recording") recorder.stop();
    recordingStreamRef.current?.getTracks().forEach((track) => track.stop());
    if (waveformFrameRef.current !== null) cancelAnimationFrame(waveformFrameRef.current);
    waveformFrameRef.current = null;
    waveformAnalyserRef.current = null;
    void waveformAudioContextRef.current?.close().catch(() => undefined);
    waveformAudioContextRef.current = null;
  }, []);

  const send = async (
    textOverride?: string,
    audioMetadata?: { audioObjectPath: string; audioMimeType: string; audioDurationMs: number },
    onAssistantResponse?: (answer: string) => Promise<void>,
    allowDuringAudioTranscription = false,
  ) => {
    const accountId = session?.authUserId || null;
    const clean = (textOverride ?? text).trim();
    if (!clean || !providerReady || busy || (audioUploading && !audioMetadata && !allowDuringAudioTranscription) || pendingBinAction || !canUse || !accountId || !isCurrent(accountId) || hydratedAccount !== accountId || hydratedDate !== selectedDate) return;
    const retryIntent = /^(?:أعد\s*المحاولة|اعِد\s*المحاولة|اعد\s*المحاولة|كرر\s*المحاولة|retry|كمل|تابع)[.!؟\s]*$/iu.test(clean);
    if (retryIntent) {
      const failedTasks = pending.filter((row) =>
        row.actorAccountId === accountId
        && queueConversationDate(row) === selectedDate
        && row.state === "NEEDS_ATTENTION"
        && Boolean(row.text)
      ).sort((a, b) => b.sequence - a.sequence);
      if (failedTasks.length === 1) {
        if (!navigator.onLine) {
          setError("يلزم الاتصال بالإنترنت لاستكمال المهمة السابقة من آخر نقطة محفوظة.");
          return;
        }
        setText("");
        setError("");
        void retryQueued(failedTasks[0]);
        return;
      }
      if (failedTasks.length > 1) {
        setError("توجد أكثر من مهمة متوقفة في محادثة هذا اليوم. اختر زر «إعادة المحاولة» بجانب المهمة المقصودة حتى لا أستأنف مهمة غير صحيحة.");
        return;
      }
    }
    if (/\bBIN\b\s*[:：]?\s*\d{4,32}/i.test(clean)) {
      setText("");
      setError("لا ترسل رمز BIN داخل المحادثة؛ أدخله فقط في خانة التأكيد الأمني.");
      return;
    }
    const operation = accountScopeRef.current.generation;
    const baseMessages = messages;
    const historySnapshot = buildSarahHistorySnapshot(baseMessages.map((message) => {
      const priorTask = message.queueId ? pending.find((row) => row.id === message.queueId) : undefined;
      const taskNeedsAttention = message.status === "failed" || priorTask?.state === "NEEDS_ATTENTION";
      if (!taskNeedsAttention) return { role: message.role, text: message.text };
      const errorCode = priorTask?.lastErrorCode || "AI_REQUEST_INTERRUPTED";
      return {
        role: message.role,
        text: `${message.text}\n\n[سجل مهمة سابقة: توقفت دون رد نهائي. الحالة: NEEDS_ATTENTION. رمز الخطأ: ${errorCode}. هذه معلومة تاريخية فقط؛ لا تستأنف المهمة إلا إذا طلب المستخدم ذلك صراحةً.]`,
      };
    }));
    setError("");
    setBusy(true);
    setBusyStatus("جارٍ إرسال طلبك إلى سارة...");
    const id = crypto.randomUUID();
    const correlationId = crypto.randomUUID();
    const messageCreatedAt = new Date().toISOString();
    const localQueueStartedAt = performance.now();
    try {
      await sarahInputQueue.enqueue({
        id, actorAccountId: accountId, deviceId: "web-client", kind: "text",
        state: navigator.onLine ? "READY_TO_SEND" : "QUEUED_OFFLINE",
        text: clean,
        correlationId,
        conversationDate: selectedDate,
        historySnapshot,
        ...(audioMetadata ? { audioObjectPath: audioMetadata.audioObjectPath, audioMimeType: audioMetadata.audioMimeType, audioDurationMs: audioMetadata.audioDurationMs } : {}),
      });
      if (!isCurrent(accountId, operation)) return;
      setText("");
      const optimisticMessages: Message[] = [...baseMessages, {
        role: "user",
        text: clean,
        createdAt: messageCreatedAt,
        status: navigator.onLine ? "sending" : "offline",
        queueId: id,
        statusText: navigator.onLine ? "جارٍ الإرسال" : "بانتظار عودة الاتصال",
        ...(audioMetadata ? { messageType: "audio" as const, ...audioMetadata } : {}),
      }];
      setMessages(optimisticMessages);
      setTaskProgressByQueueId((previous) => ({ ...previous, [id]: { statusText: "جارٍ إرسال طلبك إلى سارة...", status: "RUNNING", steps: [] } }));
      // Persist the user's message before network work so interrupted uploads
      // remain visible in the conversation after reload.
      await sarahConversationStore.saveDaily(accountId, selectedDate, optimisticMessages, conversationGenerationRef.current, dailyConversationTitle(selectedDate)).catch(() => undefined);
      await refreshQueue(accountId, operation);
      if (!isCurrent(accountId, operation)) return;
      if (!navigator.onLine) {
        const offlineMessages = [...baseMessages, {
          role: "user" as const,
          text: clean,
          createdAt: messageCreatedAt,
          status: "offline" as const,
          queueId: id,
          statusText: "بانتظار عودة الاتصال",
          ...(audioMetadata ? { messageType: "audio" as const, ...audioMetadata } : {}),
        }];
        setMessages(offlineMessages);
        await sarahConversationStore.saveDaily(accountId, selectedDate, offlineMessages, conversationGenerationRef.current, dailyConversationTitle(selectedDate));
        return;
      }
      await sarahInputQueue.transition(accountId, id, "UPLOADING");
      const localQueuePreflightMs = Math.round(performance.now() - localQueueStartedAt);
      console.info("[SarahClientTiming]", { requestId: correlationId, stage: "local_queue_preflight", durationMs: localQueuePreflightMs });
      if (localQueuePreflightMs >= 500) {
        recordSarahDiagnostic("timing", "SARAH_TIMING_LOCAL_QUEUE_PREFLIGHT", `durationMs=${localQueuePreflightMs}`);
      }
      if (!isCurrent(accountId, operation)) return;
      try {
        const response = await sendWithLocalActions(
          clean,
          accountId,
          historySnapshot,
          correlationId,
          undefined,
          undefined,
          false,
          () => {
            setBusyStatus("تم استلام طلبك من الخادم؛ سارة تتابع العمل عليه");
            setTaskProgressByQueueId((previous) => ({
              ...previous,
              [id]: { ...(previous[id] || { steps: [], status: "RUNNING" }), statusText: "تم استلام الطلب من الخادم؛ سارة تتابع العمل عليه" },
            }));
            setMessages((prev) => prev.map((item) => item.queueId === id
              ? { ...item, status: "sent", statusText: undefined }
              : item));
          },
          async () => { await sarahInputQueue.renewUploadLease(accountId, id); },
          (progress) => { if (isCurrent(accountId, operation)) applyTaskProgress(id, progress); },
        );
        if (!isCurrent(accountId, operation)) return;
        if (response.requiresBin) {
          await sarahInputQueue.transition(accountId, id, "WAITING_FOR_CONFIRMATION", {
            lastErrorCode: response.binError || "BIN_REQUIRED",
            pendingBinAction: response.pendingAction,
          });
          setPendingBinAction({ id, correlationId, text: clean, createdAt: messageCreatedAt, historySnapshot, baseMessages, pendingAction: response.pendingAction });
          setMessages((prev) => prev.map((item) => item.queueId === id
            ? { ...item, status: "waiting_confirmation", statusText: "بانتظار التأكيد الأمني" }
            : item));
          setBinValue("");
          setBinError(binErrorMessage(response.binError));
          await refreshQueue(accountId, operation);
          return;
        }
        await sarahInputQueue.transition(accountId, id, "SENT_TO_AI", { resultRef: correlationId });
        const completedMessages = [
          ...baseMessages,
          { role: "user" as const, text: clean, createdAt: messageCreatedAt, queueId: id, ...(audioMetadata ? { messageType: "audio" as const, ...audioMetadata } : {}) },
          { role: "assistant" as const, text: response.answer, createdAt: new Date().toISOString(), queueId: id },
        ];
        await sarahConversationStore.saveDaily(accountId, selectedDate, completedMessages, conversationGenerationRef.current, dailyConversationTitle(selectedDate));
        await sarahInputQueue.transition(accountId, id, "COMPLETED");
        if (!isCurrent(accountId, operation)) return;
        setMessages(completedMessages);
        await refreshQueue(accountId, operation);
        if (onAssistantResponse && response.answer.trim()) {
          await onAssistantResponse(response.answer);
        }
      } catch (err) {
        if (!isCurrent(accountId, operation)) return;
        const offline = typeof navigator !== "undefined" && !navigator.onLine;
        await sarahInputQueue.transition(accountId, id, offline ? "QUEUED_OFFLINE" : "NEEDS_ATTENTION", {
          lastErrorCode: err instanceof SarahServiceError ? err.code : err instanceof SarahPartialTaskError ? err.errorCode : err instanceof Error ? err.message.slice(0, 80) : "AI_REQUEST_FAILED",
        });
        setMessages((prev) => prev.map((item) => item.queueId === id
          ? { ...item, status: offline ? "offline" : "failed", statusText: offline ? "بانتظار عودة الاتصال" : "فشلت المهمة" }
          : item));
        throw err;
      }
    } catch (err) {
      const diagnosticCode = err instanceof SarahServiceError ? err.code
        : err instanceof SarahPartialTaskError ? err.errorCode
          : err instanceof Error ? err.name : "UNKNOWN_ERROR";
      recordSarahDiagnostic("chat-operation", diagnosticCode);
      if (isCurrent(accountId, operation)) {
        const offline = typeof navigator !== "undefined" && !navigator.onLine;
        const partialSummary = err instanceof SarahPartialTaskError ? err.partialSummary : null;
        setError("");
        const failureMessages: Message[] = [
          ...baseMessages,
          {
            role: "user",
            text: clean,
            createdAt: messageCreatedAt,
            status: offline ? "offline" : "failed",
            queueId: id,
            statusText: offline ? "بانتظار عودة الاتصال" : partialSummary ? "توقفت بعد تنفيذ بعض الخطوات؛ راجع التقرير" : "توقفت قبل وصول الرد النهائي؛ يمكن استكمالها من آخر نقطة محفوظة",
            ...(audioMetadata ? { messageType: "audio" as const, ...audioMetadata } : {}),
          },
          {
            role: "assistant" as const,
            text: partialSummary || (offline
              ? "انقطع الاتصال أثناء إرسال الطلب؛ بقيت المهمة محفوظة ويمكن استكمالها عند عودة الاتصال."
              : err instanceof Error ? err.message : "تعذر تنفيذ الطلب بسبب خطأ غير معروف."),
            createdAt: new Date().toISOString(),
            queueId: id,
          },
        ];
        setMessages(failureMessages);
        await sarahConversationStore.saveDaily(accountId, selectedDate, failureMessages, conversationGenerationRef.current, dailyConversationTitle(selectedDate)).catch(() => undefined);
        await refreshQueue(accountId, operation);
      }
    } finally {
      if (isCurrent(accountId, operation)) {
        setBusy(false);
        setBusyStatus("سارة جاهزة لمساعدتك");
      }
    }
  };

  const clearTranscript = async () => {
    const accountId = session?.authUserId || null;
    if (!accountId || busy || hydratedAccount !== accountId || hydratedDate !== selectedDate || !isCurrent(accountId)) return;
    if (!window.confirm("مسح محادثة هذا اليوم فقط؟")) return;
    const operation = accountScopeRef.current.generation;
    try {
      const nextGeneration = await sarahConversationStore.clearDaily(accountId, selectedDate, dailyConversationTitle(selectedDate));
      if (!isCurrent(accountId, operation)) return;
      conversationGenerationRef.current = nextGeneration;
      setMessages([]);
      setHasOlderMessages(false);
      olderCursorRef.current = null;
      scrollRestoreRef.current = null;
      stickToBottomRef.current = true;
      setHydratedDate(selectedDate);
      setError("");
    } catch (err) {
      if (isCurrent(accountId, operation)) setError(err instanceof Error ? err.message : "CONVERSATION_CLEAR_FAILED");
    }
  };

  const retryQueued = async (record: SarahInputRecord) => {
    const accountId = session?.authUserId || null;
    if (!accountId || busy || !navigator.onLine || !isCurrent(accountId) || record.actorAccountId !== accountId || !record.text || hydratedAccount !== accountId) return;
    const operation = accountScopeRef.current.generation;
    setBusy(true); setBusyStatus("سارة تستأنف المهمة من آخر نقطة محفوظة..."); setError("");
    setTaskProgressByQueueId((previous) => ({ ...previous, [record.id]: { statusText: "سارة تستأنف المهمة من آخر نقطة محفوظة...", status: "RUNNING", steps: previous[record.id]?.steps || [] } }));
    setMessages((prev) => prev.map((item) => item.queueId === record.id
      ? { ...item, status: "sending", statusText: undefined }
      : item));
    try {
      if (record.state === "SENT_TO_AI") {
        await sarahInputQueue.transition(accountId, record.id, "NEEDS_ATTENTION", {
          lastErrorCode: "TRANSCRIPT_SAVE_INTERRUPTED",
        });
      }
      if (record.state === "NEEDS_ATTENTION" || record.state === "QUEUED_OFFLINE"
        || record.state === "WAITING_FOR_CONFIRMATION" || record.state === "SENT_TO_AI") {
        await sarahInputQueue.transition(accountId, record.id, "READY_TO_SEND");
      }
      await sarahInputQueue.transition(accountId, record.id, "UPLOADING");
      if (!isCurrent(accountId, operation)) return;
      const baseMessages = messages;
      const retryHistory = record.historySnapshot?.slice(-20) || buildSarahHistorySnapshot(baseMessages);
      if (!record.historySnapshot && retryHistory.at(-1)?.role === "user" && retryHistory.at(-1)?.text === record.text) retryHistory.pop();
      const response = await sendWithLocalActions(
        record.text,
        accountId,
        retryHistory,
        record.correlationId,
        undefined,
        record.pendingBinAction,
        record.state !== "QUEUED_OFFLINE" && !record.pendingBinAction,
        () => {
          setBusyStatus("تم استلام طلبك من الخادم؛ سارة تتابع العمل عليه");
          setMessages((prev) => prev.map((item) => item.queueId === record.id
            ? { ...item, status: "sent", statusText: "تم استلام الطلب من الخادم" }
            : item));
        },
        async () => { await sarahInputQueue.renewUploadLease(accountId, record.id); },
        (progress) => { if (isCurrent(accountId, operation)) applyTaskProgress(record.id, progress); },
      );
      if (!isCurrent(accountId, operation)) return;
      if (response.requiresBin) {
        await sarahInputQueue.transition(accountId, record.id, "WAITING_FOR_CONFIRMATION", {
          lastErrorCode: response.binError || "BIN_REQUIRED",
          pendingBinAction: response.pendingAction || record.pendingBinAction,
        });
        setMessages((prev) => prev.map((item) => item.queueId === record.id
          ? { ...item, status: "waiting_confirmation", statusText: "بانتظار التأكيد الأمني" }
          : item));
        setPendingBinAction({
          id: record.id,
          correlationId: record.correlationId,
          text: record.text,
          createdAt: record.createdAt,
          historySnapshot: retryHistory,
          baseMessages,
          pendingAction: response.pendingAction,
        });
        setBinValue("");
        setBinError(binErrorMessage(response.binError));
        return;
      }
      await sarahInputQueue.transition(accountId, record.id, "SENT_TO_AI", { resultRef: record.correlationId });
      const hasUserMessage = baseMessages.some((message) => message.role === "user" && message.text === record.text);
      const retryMessages = (hasUserMessage
        ? baseMessages
        : [...baseMessages, { role: "user" as const, text: record.text, createdAt: record.createdAt, queueId: record.id, ...(record.audioObjectPath ? { messageType: "audio" as const, audioObjectPath: record.audioObjectPath, audioMimeType: record.audioMimeType, audioDurationMs: record.audioDurationMs } : {}) }])
        .map((item) => item.queueId === record.id
          ? { ...item, status: undefined, statusText: undefined }
          : item);
      const completedMessages = [...retryMessages.filter((item) => !(item.role === "assistant" && item.queueId === record.id)), { role: "assistant" as const, text: response.answer, createdAt: new Date().toISOString(), queueId: record.id }];
      await sarahConversationStore.saveDaily(accountId, selectedDate, completedMessages, conversationGenerationRef.current, dailyConversationTitle(selectedDate));
      await sarahInputQueue.transition(accountId, record.id, "COMPLETED");
      if (!isCurrent(accountId, operation)) return;
      setMessages(completedMessages);
    } catch (err) {
      const diagnosticCode = err instanceof SarahServiceError ? err.code
        : err instanceof SarahPartialTaskError ? err.errorCode
          : err instanceof Error ? err.name : "UNKNOWN_ERROR";
      recordSarahDiagnostic("chat-operation", diagnosticCode);
      if (isCurrent(accountId, operation)) {
        const offline = typeof navigator !== "undefined" && !navigator.onLine;
        try { await sarahInputQueue.transition(accountId, record.id, offline ? "QUEUED_OFFLINE" : "NEEDS_ATTENTION", { lastErrorCode: err instanceof Error ? err.message.slice(0, 80) : "AI_REQUEST_FAILED" }); } catch {}
        const partialSummary = err instanceof SarahPartialTaskError ? err.partialSummary : null;
        const failureExplanation = partialSummary || (offline
          ? "انقطع الاتصال أثناء استكمال المهمة؛ بقيت الخطوات المحفوظة كما هي."
          : err instanceof Error ? err.message : "تعذر استكمال المهمة بسبب خطأ غير معروف.");
        const failureMessages = [
          ...messages.map((item) => item.queueId === record.id && item.role === "user"
            ? { ...item, status: offline ? "offline" as const : "failed" as const, statusText: offline ? "بانتظار عودة الاتصال" : partialSummary ? "توقفت بعد تنفيذ بعض الخطوات؛ راجع التقرير" : "فشلت المهمة" }
            : item).filter((item) => !(item.role === "assistant" && item.queueId === record.id)),
          { role: "assistant" as const, text: failureExplanation, createdAt: new Date().toISOString(), queueId: record.id },
        ];
        setMessages(failureMessages);
        await sarahConversationStore.saveDaily(accountId, selectedDate, failureMessages, conversationGenerationRef.current, dailyConversationTitle(selectedDate)).catch(() => undefined);
        setError("");
      }
    } finally {
      if (isCurrent(accountId, operation)) {
        setBusy(false);
        setBusyStatus("سارة جاهزة لمساعدتك");
        await refreshQueue(accountId, operation);
      }
    }
  };

  useEffect(() => {
    const accountId = session?.authUserId || null;
    if (!accountId || hydratedAccount !== accountId) return;
    const leases = pending
      .filter((row) => row.actorAccountId === accountId && row.state === "UPLOADING" && row.uploadLeaseUntil)
      .map((row) => Date.parse(row.uploadLeaseUntil || ""))
      .filter(Number.isFinite);
    if (!leases.length) return;
    // Active chunk loops renew their lease. A closed tab cannot; recheck just
    // after the nearest lease expires, then recover that task safely.
    const nextExpiry = Math.min(...leases);
    const timer = window.setTimeout(() => {
      void refreshQueue(accountId, accountScopeRef.current.generation);
    }, Math.max(0, nextExpiry - Date.now() + 1000));
    return () => window.clearTimeout(timer);
  }, [session?.authUserId, hydratedAccount, pending, selectedDate]);

  useEffect(() => {
    const accountId = session?.authUserId || null;
    if (!accountId || hydratedAccount !== accountId) return;
    const handleOnline = async () => {
      if (busy || !isCurrent(accountId)) return;
      try {
        // Flush locally cached conversation messages after connectivity returns.
        // The store sends only messages whose content/status changed.
        await sarahConversationStore.saveDaily(
          accountId,
          selectedDate,
          messages,
          conversationGenerationRef.current,
          dailyConversationTitle(selectedDate),
        );
        const rows = await sarahInputQueue.list(accountId);
        const next = rows.find((row) => row.actorAccountId === accountId
          && Boolean(row.text)
          // Reconnect may flush messages queued offline or resume a task already
          // accepted by the server. NEEDS_ATTENTION requires an explicit user retry.
          && (row.state === "QUEUED_OFFLINE"
            || row.state === "READY_TO_SEND"
            || row.state === "SENT_TO_AI"));
        if (next) await retryQueued(next);
      } catch {
        // The message remains visible as pending; the user can retry from it.
      }
    };
    window.addEventListener("online", handleOnline);
    if (typeof navigator !== "undefined" && navigator.onLine) void handleOnline();
    return () => window.removeEventListener("online", handleOnline);
  }, [session?.authUserId, hydratedAccount, busy, messages, pending, selectedDate]);

  const openDailyConversation = (date: string) => {
    if (busy || pendingBinAction) return;
    setDrawerOpen(false);
    if (date === selectedDate) return;
    setMessages([]);
    setHasOlderMessages(false);
    setLoadingOlderMessages(false);
    loadingOlderRef.current = false;
    olderCursorRef.current = null;
    scrollRestoreRef.current = null;
    stickToBottomRef.current = true;
    setHydratedDate(null);
    setSelectedDate(date);
    setSearchQuery("");
    setSearchResultIndex(-1);
    messageElementRefs.current = {};
  };
  const startTodayConversation = () => openDailyConversation(gazaDateKey());
  const visibleConversations = showAllConversations ? dailyConversations : dailyConversations.slice(0, 7);
  // A user message and its assistant reply intentionally share queueId.
  // Include the role so React keys and swipe/timestamp state remain unique.
  const messageIdentity = (message: Message, index: number) => message.archiveKey
    ? `${message.role}-${message.archiveKey}`
    : message.queueId
      ? `${message.role}-${message.queueId}`
      : `${message.role}-${index}-${message.createdAt || message.text.slice(0, 24)}`;

  const loadOlderMessages = async () => {
    const accountId = session?.authUserId || null;
    const cursor = olderCursorRef.current;
    const container = messagesContainerRef.current;
    if (!accountId || !cursor || !container || !hasOlderMessages || loadingOlderRef.current
      || busy || !isCurrent(accountId) || hydratedDate !== selectedDate) return;
    const operation = accountScopeRef.current.generation;
    loadingOlderRef.current = true;
    setLoadingOlderMessages(true);
    const previousHeight = container.scrollHeight;
    const previousTop = container.scrollTop;
    try {
      const page = await sarahConversationStore.loadOlderDaily(accountId, selectedDate, cursor, 25);
      if (!isCurrent(accountId, operation)) return;
      if (!page.messages.length) {
        setHasOlderMessages(false);
        return;
      }
      scrollRestoreRef.current = { height: previousHeight, top: previousTop };
      olderCursorRef.current = page.cursor || null;
      setHasOlderMessages(Boolean(page.hasMore));
      setMessages((previous) => {
        const existing = new Set(previous.map((message, index) => messageIdentity(message, index)));
        const older = page.messages.filter((message, index) => !existing.has(messageIdentity(message, index)));
        return [...older, ...previous];
      });
    } catch (err) {
      if (isCurrent(accountId, operation)) setError(err instanceof Error ? err.message : "OLDER_MESSAGES_LOAD_FAILED");
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlderMessages(false);
    }
  };

  const searchMatches = searchQuery.trim()
    ? messages.map((message, index) => ({ id: messageIdentity(message, index), text: message.text }))
      .filter((message) => message.text.toLocaleLowerCase().includes(searchQuery.trim().toLocaleLowerCase()))
    : [];
  const jumpToSearchResult = (direction: number) => {
    if (!searchMatches.length) return;
    const next = direction > 0
      ? (searchResultIndex + 1) % searchMatches.length
      : (searchResultIndex <= 0 ? searchMatches.length - 1 : searchResultIndex - 1);
    setSearchResultIndex(next);
    messageElementRefs.current[searchMatches[next].id]?.scrollIntoView({ behavior: "smooth", block: "center" });
  };
  const copyText = async (value: string, identity: string) => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value);
      else throw new Error("CLIPBOARD_UNAVAILABLE");
    } catch {
      const field = document.createElement("textarea");
      field.value = value;
      field.setAttribute("readonly", "");
      field.style.position = "fixed";
      field.style.opacity = "0";
      document.body.appendChild(field);
      field.select();
      const copied = document.execCommand("copy");
      field.remove();
      if (!copied) { setCopyNotice("تعذر النسخ؛ حدّد النص وانسخه يدويًا."); return; }
    }
    setCopiedMessageId(identity);
    setCopyNotice("تم النسخ إلى الحافظة");
    window.setTimeout(() => setCopiedMessageId((current) => current === identity ? null : current), 1800);
    window.setTimeout(() => setCopyNotice(""), 2400);
  };
  const copyConversation = () => {
    const transcript = messages.map((message) => {
      const speaker = message.role === "user" ? "أنت" : "سارة";
      return `[${messageTime(message.createdAt)}] ${speaker}:\n${message.text}`;
    }).join("\n\n");
    if (transcript) void copyText(transcript, "conversation");
  };

  const cancelBinConfirmation = async () => {
    const current = pendingBinAction;
    const accountId = session?.authUserId || null;
    if (!current || !accountId || busy || !isCurrent(accountId)) return;
    try {
      const rows = await sarahInputQueue.list(accountId);
      const durable = rows.find((row) => row.id === current.id && row.actorAccountId === accountId);
      if (!durable) throw new Error("PENDING_ACTION_NOT_FOUND");
      if (durable.state === "COMPLETED") {
        setPendingBinAction(null);
        setBinValue("");
        setBinError("");
        setError("هذه المهمة مكتملة بالفعل؛ لا يوجد تأكيد أمني يحتاج إلى إلغاء.");
        await refreshQueue(accountId, accountScopeRef.current.generation);
        return;
      }
      if (durable.state !== "WAITING_FOR_CONFIRMATION" && durable.state !== "NEEDS_ATTENTION") {
        setBinError("لم تعد المهمة تنتظر التأكيد الأمني. حدّثت حالة المهمة ولن أرسل رمز BIN.");
        await refreshQueue(accountId, accountScopeRef.current.generation);
        return;
      }
      if (durable.state === "NEEDS_ATTENTION") {
        await sarahInputQueue.transition(accountId, current.id, "READY_TO_SEND");
      }
      await sarahInputQueue.transition(accountId, current.id, "NEEDS_ATTENTION", {
        lastErrorCode: "BIN_CONFIRMATION_CANCELLED",
        pendingBinAction: undefined,
      });
      setPendingBinAction(null);
      setBinValue("");
      setBinError("");
      setMessages((prev) => prev.map((item) => item.queueId === current.id
        ? { ...item, status: "failed", statusText: "أُلغي التأكيد الأمني؛ لم تُنفذ هذه العملية" }
        : item));
      await refreshQueue(accountId, accountScopeRef.current.generation);
    } catch {
      setBinError("تعذر تحديث حالة التأكيد الأمني. لم أُرسل رمز BIN ولم أكرر العملية.");
      await refreshQueue(accountId, accountScopeRef.current.generation);
    }
  };

  const submitBin = async () => {
    const pendingAction = pendingBinAction;
    const accountId = session?.authUserId || null;
    const bin = binValue.trim();
    if (!pendingAction || !accountId || busy || !isCurrent(accountId) || hydratedAccount !== accountId) return;
    if (!/^\d{4,}$/.test(bin) || bin.length > 32) {
      setBinError("أدخل رمز BIN رقميًا صحيحًا.");
      return;
    }

    const operation = accountScopeRef.current.generation;
    let protectedActionConfirmed = false;
    setBusy(true);
    setBusyStatus("سارة تتحقق من التأكيد الأمني وتستكمل المهمة...");
    setError("");
    setBinError("");
    try {
      const rows = await sarahInputQueue.list(accountId);
      const current = rows.find((row) => row.id === pendingAction.id);
      if (!current || current.actorAccountId !== accountId) throw new Error("PENDING_ACTION_NOT_FOUND");
      if (current.state === "COMPLETED") {
        setPendingBinAction(null);
        setBinValue("");
        setBinError("");
        setError("هذه المهمة اكتملت بالفعل. لم أرسل BIN مرة أخرى ولم أكرر العملية.");
        await refreshQueue(accountId, operation);
        return;
      }
      if (!canResumeBinConfirmationState(current.state)) {
        setBinError("المهمة لم تعد بانتظار تأكيد BIN؛ لن أرسل الرمز مرة أخرى.");
        await refreshQueue(accountId, operation);
        return;
      }
      await sarahInputQueue.transition(accountId, pendingAction.id, "READY_TO_SEND");
      await sarahInputQueue.transition(accountId, pendingAction.id, "UPLOADING");
      if (!isCurrent(accountId, operation)) return;

      const confirmationResponse = await sendWithLocalActions(
        pendingAction.text,
        accountId,
        pendingAction.historySnapshot,
        pendingAction.correlationId,
        bin,
        pendingAction.pendingAction,
      );
      setBinValue("");
      if (!isCurrent(accountId, operation)) return;
      if (confirmationResponse.requiresBin) {
        await sarahInputQueue.transition(accountId, pendingAction.id, "WAITING_FOR_CONFIRMATION", {
          lastErrorCode: confirmationResponse.binError || "BIN_REQUIRED",
          pendingBinAction: confirmationResponse.pendingAction || pendingAction.pendingAction,
        });
        setPendingBinAction({
          ...pendingAction,
          pendingAction: confirmationResponse.pendingAction || pendingAction.pendingAction,
        });
        setBinError(binErrorMessage(confirmationResponse.binError) || "أدخل رمز BIN لإكمال العملية.");
        return;
      }

      // A successful HTTP response alone is not enough: require the server-side
      // confirmation acknowledgement before clearing the secure prompt permanently.
      if (confirmationResponse.confirmationApplied !== true) throw new Error("BIN_CONFIRMATION_NOT_ACKNOWLEDGED");
      // The server has acknowledged the protected mutation. From this point on,
      // never show the same PIN prompt again: only the saved task continuation may run.
      protectedActionConfirmed = true;
      await sarahInputQueue.transition(accountId, pendingAction.id, "READY_TO_SEND", {
        pendingBinAction: undefined,
        lastErrorCode: undefined,
      });
      await sarahInputQueue.transition(accountId, pendingAction.id, "UPLOADING");
      // Refresh the durable queue before clearing modal state. Otherwise the
      // WAITING snapshot can immediately reopen the already-confirmed PIN prompt.
      await refreshQueue(accountId, operation);
      setPendingBinAction(null);
      setBinValue("");
      setBinError("");
      setMessages((prev) => prev.map((item) => item.queueId === pendingAction.id
        ? { ...item, status: "running", statusText: "تم التحقق من التأكيد الأمني؛ جارٍ التحقق من نتيجة العملية" }
        : item));

      const continuationResponse = await sendWithLocalActions(
        pendingAction.text,
        accountId,
        pendingAction.historySnapshot,
        pendingAction.correlationId,
        undefined,
        undefined,
        true,
        undefined,
        async () => { await sarahInputQueue.renewUploadLease(accountId, pendingAction.id); },
        (progress) => { if (isCurrent(accountId, operation)) applyTaskProgress(pendingAction.id, progress); },
      );
      if (!isCurrent(accountId, operation)) return;
      if (continuationResponse.requiresBin) {
        await sarahInputQueue.transition(accountId, pendingAction.id, "WAITING_FOR_CONFIRMATION", {
          lastErrorCode: continuationResponse.binError || "BIN_REQUIRED",
          pendingBinAction: continuationResponse.pendingAction,
        });
        setPendingBinAction({
          ...pendingAction,
          pendingAction: continuationResponse.pendingAction,
        });
        setMessages((prev) => prev.map((item) => item.queueId === pendingAction.id
          ? { ...item, status: "waiting_confirmation", statusText: "بانتظار تأكيد أمني إضافي" }
          : item));
        setBinError(binErrorMessage(continuationResponse.binError) || "توجد عملية أخرى تحتاج إلى تأكيد أمني.");
        return;
      }

      await sarahInputQueue.transition(accountId, pendingAction.id, "SENT_TO_AI", { resultRef: pendingAction.correlationId, pendingBinAction: undefined });
      const alreadyHasUserMessage = pendingAction.baseMessages.some(
        (message) => message.role === "user" && message.text === pendingAction.text
      );
      const transcriptBeforeAnswer = alreadyHasUserMessage
        ? pendingAction.baseMessages
        : [...pendingAction.baseMessages, { role: "user" as const, text: pendingAction.text, createdAt: pendingAction.createdAt || new Date().toISOString() }];
      const completedMessages = [
        ...transcriptBeforeAnswer
          .filter((item) => !(item.role === "assistant" && item.queueId === pendingAction.id))
          .map((item) => item.queueId === pendingAction.id
            ? { ...item, status: undefined, statusText: undefined }
            : item),
        { role: "assistant" as const, text: continuationResponse.answer, createdAt: new Date().toISOString(), queueId: pendingAction.id },
      ];
      await sarahConversationStore.saveDaily(accountId, selectedDate, completedMessages, conversationGenerationRef.current, dailyConversationTitle(selectedDate));
      await sarahInputQueue.transition(accountId, pendingAction.id, "COMPLETED");
      await refreshQueue(accountId, operation);
      if (!isCurrent(accountId, operation)) return;
      setMessages(completedMessages);
      setPendingBinAction(null);
      setBinError("");
    } catch (err) {
      const diagnosticCode = err instanceof SarahServiceError ? err.code
        : err instanceof SarahPartialTaskError ? err.errorCode
          : err instanceof Error ? err.name : "UNKNOWN_ERROR";
      recordSarahDiagnostic("chat-operation", diagnosticCode);
      if (isCurrent(accountId, operation)) {
        const offline = typeof navigator !== "undefined" && !navigator.onLine;
        try {
          const rows = await sarahInputQueue.list(accountId);
          const current = rows.find((row) => row.id === pendingAction.id);
          if (protectedActionConfirmed && current && current.state !== "COMPLETED") {
            if (current.state === "NEEDS_ATTENTION") {
              await sarahInputQueue.transition(accountId, pendingAction.id, "READY_TO_SEND", {
                pendingBinAction: undefined,
                lastErrorCode: undefined,
              });
            }
            await sarahInputQueue.transition(accountId, pendingAction.id, "NEEDS_ATTENTION", {
              lastErrorCode: "AI_TASK_INTERRUPTED_AFTER_CONFIRMED_ACTION",
              pendingBinAction: undefined,
            });
          } else if (current?.state === "UPLOADING" || current?.state === "SENT_TO_AI") {
            await sarahInputQueue.transition(accountId, pendingAction.id, offline ? "QUEUED_OFFLINE" : "NEEDS_ATTENTION", {
              lastErrorCode: err instanceof Error ? err.message.slice(0, 80) : "AI_REQUEST_FAILED",
            });
          }
        } catch {}
        const confirmationFailure = protectedActionConfirmed
          ? "تم تنفيذ العملية بعد التأكيد الأمني. تعذر فقط استكمال الرد أو بقية المهمة؛ لن أعيد تنفيذ العملية الناجحة عند المتابعة."
          : offline
            ? "انقطع الاتصال أثناء التأكيد الأمني؛ تحقق من حالة العملية قبل إعادة المحاولة."
            : err instanceof Error ? err.message : "تعذر إكمال التأكيد الأمني.";
        setMessages((prev) => [
          ...prev.map((item) => item.queueId === pendingAction.id
            ? { ...item, status: offline ? "offline" as const : "failed" as const, statusText: offline ? "بانتظار عودة الاتصال" : protectedActionConfirmed ? "تم تنفيذ العملية المحمية؛ تعذر استكمال الرد النهائي" : "توقفت المهمة قبل تأكيد نجاح العملية" }
            : item).filter((item) => !(item.role === "assistant" && item.queueId === pendingAction.id)),
          { role: "assistant", text: confirmationFailure, createdAt: new Date().toISOString(), queueId: pendingAction.id },
        ]);
        const confirmationTranscript = pendingAction.baseMessages.some(
          (item) => item.role === "user" && item.text === pendingAction.text
        ) ? pendingAction.baseMessages : [
          ...pendingAction.baseMessages,
          { role: "user" as const, text: pendingAction.text, createdAt: pendingAction.createdAt, queueId: pendingAction.id, status: "failed" as const },
        ];
        await sarahConversationStore.saveDaily(accountId, selectedDate, [
          ...confirmationTranscript.filter((item) => !(item.role === "assistant" && item.queueId === pendingAction.id)),
          { role: "assistant", text: confirmationFailure, createdAt: new Date().toISOString(), queueId: pendingAction.id },
        ], conversationGenerationRef.current, dailyConversationTitle(selectedDate)).catch(() => undefined);
        setError("");
        setPendingBinAction(null);
        setBinValue("");
        setBinError("");
        if (protectedActionConfirmed) {
          const notice = "تم تنفيذ العملية بعد التأكيد الأمني. تعذر فقط استكمال الرد أو بقية المهمة؛ لن أعيد تنفيذ العملية الناجحة عند المتابعة.";
          setMessages((prev) => [...prev.filter((item) => !(item.role === "assistant" && item.queueId === pendingAction.id)), {
            role: "assistant", text: notice, createdAt: new Date().toISOString(), queueId: pendingAction.id,
          }]);
        }
      }
    } finally {
      setBinValue("");
      if (isCurrent(accountId, operation)) {
        setBusy(false);
        setBusyStatus("سارة جاهزة لمساعدتك");
        await refreshQueue(accountId, operation);
      }
    }
  };

  if (!canUse) return <div className="p-6 text-center text-sm text-gray-500">لا تملك صلاحية استخدام سارة.</div>;

  return (
    <section dir={dir} className="relative flex h-[100dvh] max-h-[100dvh] w-full flex-col gap-4 overflow-hidden p-3 sm:p-5">
      <header className="flex items-center justify-between gap-3">
        <button type="button" onClick={() => setDrawerOpen(true)} aria-label={locale === "en" ? "Open Sarah conversations" : "فتح محادثات سارة"} className="inline-flex min-w-0 items-center gap-3 rounded-2xl px-2 py-1 text-gray-900 transition hover:bg-gray-100 dark:text-[#daf1de] dark:hover:bg-[#0c312b]">
          <SarahAvatar state={voicePresenceState} size="md" />
          <span className={`min-w-0 ${dir === "rtl" ? "text-right" : "text-left"}`}>
            <span className="flex items-center gap-1 font-bold text-lg"><span>{locale === "en" ? "Sarah" : "سارة"}</span><ChevronDown className="h-4 w-4 text-gray-400" /></span>
            <span className="block text-[11px] text-gray-500">{locale === "en" ? "Your personal assistant" : "مساعدتك الشخصية"}</span>
          </span>
        </button>
        <div className="flex shrink-0 items-center gap-1">
          <SarahDiagnosticsButton />
          <button type="button" onClick={() => { setSearchOpen((value) => !value); setSearchQuery(""); setSearchResultIndex(-1); }} aria-label="البحث في المحادثة" title="البحث في المحادثة" className="rounded-xl p-2.5 text-gray-500 transition hover:bg-gray-100 dark:hover:bg-[#0c312b]"><Search className="h-5 w-5" /></button>
          <button type="button" disabled={!messages.length} onClick={copyConversation} aria-label="نسخ المحادثة" title="نسخ المحادثة" className="rounded-xl p-2.5 text-gray-500 transition hover:bg-gray-100 disabled:opacity-30 dark:hover:bg-[#0c312b]"><ClipboardCopy className="h-5 w-5" /></button>
        </div>
      </header>
      {searchOpen && <div className="flex items-center gap-2 rounded-xl border border-gray-200 bg-white px-3 py-2 dark:border-[#123832] dark:bg-[#061f1c]">
        <Search className="h-4 w-4 shrink-0 text-gray-400" />
        <input autoFocus value={searchQuery} onChange={(event) => { setSearchQuery(event.target.value); setSearchResultIndex(-1); }} placeholder="ابحث في هذه المحادثة..." className="min-w-0 flex-1 bg-transparent text-sm outline-none" />
        {searchQuery.trim() && <span className="shrink-0 text-[11px] tabular-nums text-gray-500">{searchMatches.length ? `${searchResultIndex < 0 ? 0 : searchResultIndex + 1} / ${searchMatches.length}` : "لا توجد نتائج"}</span>}
        <button type="button" disabled={!searchMatches.length} onClick={() => jumpToSearchResult(-1)} aria-label="النتيجة السابقة" className="rounded-lg p-1.5 hover:bg-gray-100 disabled:opacity-30 dark:hover:bg-[#0c312b]"><ChevronUp className="h-4 w-4" /></button>
        <button type="button" disabled={!searchMatches.length} onClick={() => jumpToSearchResult(1)} aria-label="النتيجة التالية" className="rounded-lg p-1.5 hover:bg-gray-100 disabled:opacity-30 dark:hover:bg-[#0c312b]"><ChevronDown className="h-4 w-4" /></button>
        <button type="button" onClick={() => { setSearchOpen(false); setSearchQuery(""); }} aria-label="إغلاق البحث" className="rounded-lg p-1.5 hover:bg-gray-100 dark:hover:bg-[#0c312b]"><X className="h-4 w-4" /></button>
      </div>}
      {drawerOpen && <div className="fixed inset-0 z-[100] bg-black/45" onClick={() => setDrawerOpen(false)}>
        <aside dir="rtl" className="absolute inset-y-0 right-0 flex w-[min(88vw,360px)] flex-col border-l border-gray-200 bg-white p-4 shadow-2xl dark:border-[#123832] dark:bg-[#061f1c]" onClick={(event) => event.stopPropagation()}>
          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2 font-bold"><Sparkles className="h-5 w-5 text-emerald-600" /> سارة</div>
            <button type="button" onClick={() => setDrawerOpen(false)} aria-label="إغلاق القائمة" className="rounded-lg p-2 hover:bg-gray-100 dark:hover:bg-[#0c312b]"><X className="h-5 w-5" /></button>
          </div>
          <button type="button" disabled={busy || audioUploading || isRecording || Boolean(audioBlob) || voiceCallOpen || Boolean(pendingBinAction)} onClick={startTodayConversation} className="mb-3 flex w-full items-center gap-2 rounded-xl bg-emerald-700 px-3 py-3 text-sm font-semibold text-white disabled:opacity-50">
            <MessageSquare className="h-4 w-4" /> محادثة اليوم
          </button>
          <div className="mb-2 text-xs font-semibold text-gray-500">المحادثات اليومية</div>
          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
            {visibleConversations.map((conversation) => <button key={conversation.id} type="button" disabled={busy || audioUploading || isRecording || Boolean(audioBlob) || voiceCallOpen || Boolean(pendingBinAction)} onClick={() => openDailyConversation(conversation.date)} className={`flex w-full items-center gap-3 rounded-xl px-3 py-3 text-right text-sm transition hover:bg-gray-100 disabled:opacity-50 dark:hover:bg-[#0c312b] ${selectedDate === conversation.date ? "bg-emerald-50 font-semibold text-emerald-800 dark:bg-[#0c312b] dark:text-[#daf1de]" : "text-gray-700 dark:text-gray-300"}`}>
              <MessageSquare className="h-4 w-4 shrink-0 opacity-70" />
              <span className="min-w-0 flex-1 truncate">{conversation.title || dailyConversationTitle(conversation.date)}</span>
              <span className="text-[10px] text-gray-400">{conversation.date.slice(5).split("-").reverse().join("/")}</span>
            </button>)}
            {!dailyConversations.length && <p className="px-2 py-5 text-center text-xs text-gray-500">لا توجد محادثات سابقة.</p>}
            {dailyConversations.length > 7 && <button type="button" onClick={() => setShowAllConversations((value) => !value)} className="w-full rounded-xl px-3 py-3 text-xs font-semibold text-emerald-700 hover:bg-emerald-50 dark:text-emerald-300 dark:hover:bg-[#0c312b]">{showAllConversations ? "عرض آخر 7 أيام" : "إظهار المزيد"}</button>}
          </div>
          <div className="mt-4 flex justify-center border-t border-gray-200 pt-4 dark:border-[#123832]">
            <button type="button" onClick={() => { setDrawerOpen(false); onExit?.(); }} className="inline-flex min-w-36 items-center justify-center gap-2 rounded-full border border-red-200 px-6 py-3 text-sm font-semibold text-red-600 transition hover:bg-red-50 dark:border-red-900/60 dark:text-red-300 dark:hover:bg-red-950/30">
              <LogOut className="h-4 w-4" /> خروج
            </button>
          </div>
        </aside>
      </div>}
      <div
        ref={messagesContainerRef}
        onScroll={(event) => {
          const container = event.currentTarget;
          const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
          stickToBottomRef.current = distanceFromBottom < 100;
          if (container.scrollTop < 90 && hasOlderMessages) void loadOlderMessages();
        }}
        className="min-h-0 flex-1 flex flex-col gap-3 overflow-y-auto overscroll-contain px-1 py-2"
      >
        {hasOlderMessages && <div className="flex justify-center py-1">
          <button type="button" onClick={() => void loadOlderMessages()} disabled={loadingOlderMessages || busy} className="rounded-full border border-gray-200 px-4 py-2 text-xs font-medium text-gray-500 transition hover:border-emerald-400 hover:text-emerald-700 disabled:opacity-50 dark:border-[#24554b] dark:hover:text-emerald-200">
            {loadingOlderMessages ? "جارٍ تحميل الرسائل الأقدم..." : "تحميل رسائل أقدم"}
          </button>
        </div>}
        {!messages.length && <p className="py-12 text-center text-sm text-gray-500">احكيلي شو بدك، وبساعدك.</p>}
        {error && <div className="flex items-start gap-2 rounded-xl bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/30 dark:text-red-300"><AlertCircle className="h-4 w-4 shrink-0" /><span>{error}</span></div>}
        {messages.map((message, index) => {
          const identity = messageIdentity(message, index);
          const isCurrentSearchResult = searchResultIndex >= 0 && searchMatches[searchResultIndex]?.id === identity;
          const time = messageTime(message.createdAt);
          const bubble = <div
            className={`max-w-full whitespace-pre-wrap rounded-2xl px-4 py-3 text-sm leading-7 ${message.role === "user" ? "bg-emerald-600 text-white" : "bg-gray-100 text-gray-900 dark:bg-[#0c312b] dark:text-[#daf1de]"}`}>
            <SarahMessageContent text={message.text} />
            {message.role === "user" && message.messageType === "audio" && message.audioObjectPath && session?.authUserId && (
              <SarahAudioPlayer accountId={session.authUserId} path={message.audioObjectPath} durationMs={message.audioDurationMs} />
            )}
            {message.role === "assistant" && message.statusText && <div className="mt-2 border-t border-current/10 pt-2 text-[11px] opacity-80">{message.statusText}</div>}
            {message.role === "user" && (message.status === "failed" || message.status === "offline") && message.queueId && pending.find((item) => item.id === message.queueId) && (
              <button type="button" disabled={busy || !navigator.onLine} onClick={() => {
                const row = pending.find((item) => item.id === message.queueId);
                if (row) void retryQueued(row);
              }} className="mt-2 rounded-lg border border-current/30 px-2 py-1 text-xs disabled:opacity-40">إعادة المحاولة</button>
            )}
          </div>;
          const timeNode = time ? <time className="shrink-0 text-[10px] tabular-nums text-gray-400">{time}</time> : null;
          const taskProgress = message.role === "user" && message.queueId ? taskProgressByQueueId[message.queueId] : undefined;
          return <React.Fragment key={identity}><div ref={(node) => { messageElementRefs.current[identity] = node; }} className={`flex w-full items-end gap-2 rounded-2xl transition ${message.role === "user" ? "justify-start" : "justify-end"} ${isCurrentSearchResult ? "ring-2 ring-amber-400 ring-offset-2 ring-offset-transparent" : ""}`}>
            {message.role === "assistant" && <span className="mb-7"><SarahAvatar state="idle" size="sm" /></span>}
            <div className={`flex min-w-0 max-w-[92%] flex-col gap-1 ${message.role === "user" ? "items-start" : "items-end"}`}>
              {bubble}
              {message.role === "user" && (message.status === "sending" || message.status === "offline") && <div className="px-2 text-[10px]">
                {message.status === "sending"
                  ? <span className="sarah-send-shimmer">{locale === "en" ? "Sending to Sarah..." : "يتم الإرسال إلى سارة..."}</span>
                  : <span className="text-gray-400">{locale === "en" ? "Waiting for connection" : "بانتظار عودة الاتصال"}</span>}
              </div>}
              <div className="flex items-center gap-3 px-1 text-[10px] text-gray-400">
                <button type="button" onClick={() => void copyText(message.text, identity)} className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 transition hover:bg-gray-100 hover:text-emerald-700 dark:hover:bg-[#0c312b] dark:hover:text-emerald-200">
                  {copiedMessageId === identity ? <Check className="h-3.5 w-3.5" /> : <ClipboardCopy className="h-3.5 w-3.5" />}
                  {copiedMessageId === identity ? "تم النسخ" : "نسخ"}
                </button>
                {timeNode}
              </div>
            </div>
          </div>
          {taskProgress && taskProgress.status !== "COMPLETED" && taskProgress.status !== "FAILED" && <div role="status" aria-live="polite" className="flex w-full justify-end px-1">
            <div className="flex max-w-[86%] flex-col gap-1.5 py-1 text-xs leading-6 text-gray-500 dark:text-gray-400">
              <div className="font-medium text-emerald-700 dark:text-emerald-300">{taskProgress.statusText || busyStatus}</div>
              {taskProgress.steps.map((step, stepIndex) => <div key={stepIndex} className={step.status === "running" ? "font-semibold text-gray-700 dark:text-gray-200" : "opacity-80"}>
                {step.label}{step.status === "running" ? (locale === "en" ? " — in progress" : " — قيد التنفيذ") : step.status === "succeeded" ? (locale === "en" ? " — done" : " — اكتملت") : step.status === "failed" ? (locale === "en" ? " — failed" : " — تعذّر") : ""}
              </div>)}
            </div>
          </div>}
          </React.Fragment>;
        })}
      </div>
      {pendingBinAction && <div className="rounded-2xl border border-amber-400/60 bg-amber-50 p-4 text-sm dark:bg-amber-950/20">
        <div className="mb-1 font-semibold">تأكيد أمني مطلوب</div>
        <p className="mb-3 text-gray-700 dark:text-gray-300">هذه العملية تتطلب رمز BIN الخاص بحسابك. أدخله هنا فقط؛ لن يُضاف إلى المحادثة أو سجل الرسائل أو يُرسل إلى Gemini.</p>
        <p className="mb-3 rounded-lg bg-white/70 px-3 py-2 text-xs font-semibold text-gray-800 dark:bg-black/20 dark:text-amber-100">العملية التي ستؤكدها: {describePendingBinAction(pendingBinAction.pendingAction)}</p>
        <input
          type="password"
          inputMode="numeric"
          autoComplete="off"
          maxLength={32}
          value={binValue}
          onChange={(event) => { setBinValue(event.target.value.replace(/[^0-9]/g, "").slice(0, 32)); setBinError(""); }}
          placeholder="رمز BIN"
          aria-label="رمز BIN"
          className="mb-2 w-full rounded-xl border border-gray-300 bg-white px-3 py-3 text-left tracking-[0.3em] outline-none focus:border-emerald-500 dark:border-[#31554f] dark:bg-[#061f1c]"
          disabled={busy}
        />
        {binError && <p className="mb-2 text-xs text-red-600 dark:text-red-300">{binError}</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy || !binValue.trim()} onClick={() => void submitBin()} className="rounded-xl bg-emerald-700 px-4 py-2 font-semibold text-white disabled:opacity-40">تأكيد وتنفيذ</button>
          <button type="button" disabled={busy} onClick={() => void cancelBinConfirmation()} className="rounded-xl border border-gray-300 px-4 py-2 dark:border-[#31554f]">إلغاء</button>
        </div>
      </div>}

      {voiceCallOpen && session?.authUserId && <SarahVoiceCall
        accountId={session.authUserId}
        disabled={!providerReady || busy || Boolean(pendingBinAction) || hydratedAccount !== session.authUserId}
        onClose={() => setVoiceCallOpen(false)}
        onSendTranscript={(recognizedText, onAssistantResponse) => send(recognizedText, undefined, onAssistantResponse)}
        onVoiceStateChange={setVoicePresenceState}
      />}
      {copyNotice && <div role="status" aria-live="polite" className="text-center text-xs text-emerald-700 dark:text-emerald-300">{copyNotice}</div>}
      {!providerReady && <div role="status" aria-live="polite" className="flex items-center justify-center gap-2 rounded-xl border border-amber-300/60 bg-amber-50/70 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/20 dark:text-amber-200">
        {providerWarmupFailed ? <AlertCircle className="h-3.5 w-3.5 shrink-0" /> : <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin" />}
        <span>{providerWarmupFailed ? "لم يكتمل تجهيز اتصال سارة والصوت؛ لن نرسل أول رسالة قبل نجاح التجهيز." : "جارٍ تجهيز الاتصال بسارة ومزوّد النص والصوت قبل أول رسالة..."}</span>
        {providerWarmupFailed && <button type="button" onClick={() => {
          const accountId = session?.authUserId;
          if (!accountId) return;
          setProviderWarmupFailed(false);
          setBusyStatus("جارٍ إعادة تجهيز سارة...");
          void Promise.all([sarahChatService.prepareSession(accountId), sarahVoiceService.warmup(accountId)]).then(() => {
            if (session?.authUserId !== accountId) return;
            setProviderReady(true);
            setBusyStatus("سارة جاهزة لمساعدتك");
            recordSarahDiagnostic("connection", "SARAH_PROVIDERS_READY", "Manual provider warmup retry completed.");
          }).catch((error) => {
            if (session?.authUserId !== accountId) return;
            setProviderWarmupFailed(true);
            setProviderReady(false);
            recordSarahDiagnostic("connection", error instanceof Error ? error.name : "PROVIDER_WARMUP_FAILED");
          });
        }} className="shrink-0 font-semibold underline">إعادة التجهيز</button>}
      </div>}
      <form onSubmit={(event) => {
        event.preventDefault();
        if (isRecording) {
          sendAfterRecordingRef.current = true;
          stopAudioRecording();
          return;
        }
        if (audioBlob) {
          void sendAudioMessage();
          return;
        }
        void send();
      }} className="flex items-end gap-2 rounded-[30px] border border-gray-200 bg-white/95 p-2 shadow-[0_8px_28px_rgba(16,64,55,0.08)] backdrop-blur-sm transition focus-within:border-emerald-500 focus-within:shadow-[0_8px_30px_rgba(16,130,100,0.14)] dark:border-[#24554b] dark:bg-[#061f1c]/95">
        {!text.trim() && !isRecording && !audioUploading && !audioBlob && <button type="button" onClick={() => setVoiceCallOpen((open) => !open)} disabled={busy || Boolean(pendingBinAction) || hydratedAccount !== session?.authUserId} aria-label={locale === "en" ? "Start Sarah voice conversation" : "فتح المحادثة الصوتية مع سارة"} title={locale === "en" ? "Voice conversation" : "محادثة صوتية"} className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-gradient-to-br from-sky-50 to-emerald-50 text-sky-700 shadow-sm transition hover:scale-[1.03] hover:shadow-md disabled:opacity-40 dark:from-[#0c312b] dark:to-[#102c38] dark:text-sky-200">
          <AudioLines className="h-[19px] w-[19px]" />
        </button>}
        {isRecording ? (
          <div role="status" aria-live="polite" className="flex min-h-12 min-w-0 flex-1 items-center gap-2 rounded-full border border-red-300 bg-red-50 px-3 py-1.5 dark:border-red-900/60 dark:bg-red-950/30">
            <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-red-500" />
            <div className="flex h-9 min-w-0 flex-1 items-center justify-center gap-[3px] overflow-hidden" aria-label="موجة الصوت أثناء التسجيل">
              {waveformBars.map((level, index) => <span key={index} className="w-[3px] shrink-0 rounded-full bg-red-500/90 transition-[height] duration-75" style={{ height: `${Math.max(4, Math.round(level * 30))}px` }} />)}
            </div>
            <button type="button" onClick={() => void discardAudioDraft()} aria-label="إلغاء التسجيل وحذفه" title="إلغاء التسجيل" className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-gray-500 transition hover:bg-black/5 hover:text-red-600 dark:hover:bg-white/10">
              <X className="h-4 w-4" />
            </button>
            <button type="button" onClick={stopAudioRecording} aria-label="إيقاف التسجيل وتحويله إلى نص" title="إيقاف التسجيل" className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-red-600 text-white shadow-sm transition hover:bg-red-700">
              <Square className="h-4 w-4" />
            </button>
          </div>
        ) : audioUploading ? (
          <div role="status" aria-live="polite" className="flex min-h-12 min-w-0 flex-1 items-center gap-2 rounded-full border border-emerald-200 bg-emerald-50 px-4 text-sm text-emerald-800 dark:border-[#24554b] dark:bg-[#092923] dark:text-emerald-200">
            <LoaderCircle className="h-4 w-4 animate-spin" />
            <span>جارٍ تحويل التسجيل إلى نص...</span>
          </div>
        ) : audioBlob ? (
          <div className="flex min-h-12 min-w-0 flex-1 items-center gap-2 rounded-full border border-amber-300 bg-amber-50 px-3 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-200">
            <span className="min-w-0 flex-1">التسجيل محفوظ · {formatAudioDuration(audioDurationMs)} — تعذّر التحويل</span>
            <button type="button" onClick={() => void discardAudioDraft()} aria-label="حذف التسجيل" title="حذف التسجيل" className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-gray-500 hover:bg-black/5">
              <X className="h-4 w-4" />
            </button>
            <button type="button" disabled={!providerReady || busy || !navigator.onLine} onClick={() => void sendAudioMessage()} aria-label="إعادة تحويل التسجيل" title="إعادة التحويل" className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-emerald-700 text-white disabled:opacity-40">
              <ArrowUp className="h-4 w-4" />
            </button>
          </div>
        ) : (
          <>
            <button type="button" onClick={() => void startAudioRecording()} disabled={!providerReady || busy || audioUploading || voiceCallOpen || Boolean(pendingBinAction) || hydratedAccount !== session?.authUserId} aria-label="تسجيل رسالة صوتية" title="تسجيل رسالة صوتية" className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-emerald-50 text-emerald-700 transition hover:bg-emerald-100 disabled:opacity-40 dark:bg-[#0c312b] dark:text-emerald-200">
              <Mic className="h-5 w-5" />
            </button>
            <textarea
              rows={2}
              maxLength={20000}
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                const field = event.currentTarget;
                field.style.height = "auto";
                field.style.height = `${Math.min(field.scrollHeight, 160)}px`;
                field.style.overflowY = field.scrollHeight > 160 ? "auto" : "hidden";
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  if (!busy && !pendingBinAction && text.trim() && hydratedAccount === session?.authUserId) void send();
                }
              }}
              placeholder={locale === "en" ? "Message Sarah..." : "اكتب رسالتك لسارة..."}
              aria-label={locale === "en" ? "Message Sarah" : "رسالتك إلى سارة"}
              className="max-h-40 min-h-[48px] flex-1 resize-none overflow-y-hidden bg-transparent p-2 text-sm leading-6 outline-none"
              disabled={!providerReady || busy || voiceCallOpen || Boolean(pendingBinAction) || hydratedAccount !== session?.authUserId}
            />
          </>
        )}
        <Button type="submit" disabled={!providerReady || busy || audioUploading || (!isRecording && !audioBlob && !text.trim()) || (Boolean(audioBlob) && !isRecording) || voiceCallOpen || Boolean(pendingBinAction) || hydratedAccount !== session?.authUserId} className="h-11 min-w-11" aria-label={isRecording ? "إيقاف التسجيل وإرسال النص بعد تحويله" : audioBlob ? "إعادة تحويل التسجيل" : "إرسال الرسالة"} title={isRecording ? "إيقاف التسجيل وإرسال النص مباشرة" : "إرسال الرسالة"}>
          {audioUploading ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <ArrowUp className="h-4 w-4" />}
        </Button>
      </form>
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <span className="text-[10px] text-gray-400">{locale === "en" ? "Enter for a new line · Ctrl+Enter to send · Mic to dictate" : "Enter لسطر جديد · Ctrl+Enter للإرسال · المايك للإملاء الصوتي"}</span>
        <button type="button" disabled={busy || audioUploading || isRecording || Boolean(audioBlob) || voiceCallOpen || hydratedAccount !== session?.authUserId || hydratedDate !== selectedDate} onClick={() => void clearTranscript()} className="text-xs text-red-600 underline disabled:opacity-40">مسح محادثة اليوم</button>
      </div>
      <p className="text-center text-[11px] text-gray-500">تُنفّذ سارة العمليات وفق صلاحيات حسابك الحالية.</p>
      <SarahFloatingAssistant userSession={session} currentPath="/app/sarah" onNavigate={() => undefined} />
    </section>
  );
};
