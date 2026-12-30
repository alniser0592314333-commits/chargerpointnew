import React, { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Eye, EyeOff, Mic, MicOff, PhoneOff, Send, X } from "lucide-react";
import { sarahLiveControl } from "../../services/sarahLiveControl";
import type { SarahLiveRealtimeConnection } from "../../services/ai/sarahLiveRealtimeService";

type LiveLine = { id: string; source: "user" | "sarah"; text: string };

export const SarahLiveFloatingAssistant: React.FC = () => {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState("idle");
  const [detail, setDetail] = useState("");
  const [muted, setMuted] = useState(false);
  const [screenVisionOn, setScreenVisionOn] = useState(false);
  const [lines, setLines] = useState<LiveLine[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const audioRef = useRef<HTMLAudioElement>(null);
  const connectionRef = useRef<SarahLiveRealtimeConnection | null>(null);
  const startAttemptRef = useRef(0);

  const addLine = useCallback((source: "user" | "sarah", text: string) => {
    setLines((current) => [...current.slice(-29), { id: crypto.randomUUID(), source, text }]);
  }, []);

  const stopSession = useCallback(async () => {
    startAttemptRef.current += 1;
    setBusy(true);
    try {
      await connectionRef.current?.stop();
      connectionRef.current = null;
      setStatus("disconnected");
      setMuted(false);
      setScreenVisionOn(false);
    } finally {
      setBusy(false);
    }
  }, []);

  const startSession = async () => {
    if (!audioRef.current || busy) return;
    const attempt = ++startAttemptRef.current;
    setBusy(true);
    setDetail("");
    try {
      const controlStatus = await sarahLiveControl.getStatus();
      if (attempt !== startAttemptRef.current) return;
      if (!controlStatus.sessionActive || !controlStatus.accessibilityEnabled) {
        throw new Error("فعّل جلسة التحكم من إعدادات Sarah Live أولاً.");
      }
      const { createSarahLiveRealtimeClient } = await import("../../services/ai/sarahLiveRealtimeService");
      if (attempt !== startAttemptRef.current) return;
      const client = createSarahLiveRealtimeClient();
      const connection = await client.connect(audioRef.current, {
        onState: (next, message) => {
          setStatus(next);
          if (message) setDetail(message);
          if (next === "disconnected") {
            connectionRef.current = null;
            setMuted(false);
            setScreenVisionOn(false);
          }
        },
        onTranscript: (source, text, final, transcriptId) => {
          setLines((current) => {
            const index = current.findIndex((line) => line.id === transcriptId);
            if (index < 0) {
              return [...current.slice(-29), { id: transcriptId, source, text }];
            }
            const next = [...current];
            const existing = next[index];
            next[index] = { ...existing, text: final && text ? text : existing.text + (final ? "" : text) };
            return next;
          });
        },
        onToolEvent: (_name, message) => setDetail(message),
        onError: (message) => setDetail(message),
        confirmSensitiveAction: async (step) => window.confirm(
          `سارة تطلب تأكيد تنفيذ إجراء قد يكون حساساً: ${step.kind === "tapText" ? step.label : step.kind}. هل تسمح بتنفيذه؟`,
        ),
      });
      if (attempt !== startAttemptRef.current) {
        await connection.stop();
        return;
      }
      connectionRef.current = connection;
      await audioRef.current.play().catch(() => undefined);
    } catch (error) {
      if (attempt !== startAttemptRef.current) return;
      setStatus("error");
      setDetail(error instanceof Error ? error.message : "تعذر بدء الاتصال المباشر.");
    } finally {
      if (attempt === startAttemptRef.current) setBusy(false);
    }
  };

  const sendText = async () => {
    const text = draft.trim();
    if (!text || !connectionRef.current) return;
    setDraft("");
    addLine("user", text);
    try { await connectionRef.current.sendText(text); }
    catch (error) { setDetail(error instanceof Error ? error.message : "تعذر إرسال النص."); }
  };

  useEffect(() => {
    if (!sarahLiveControl.isNative()) return;
    let disposed = false;
    let removeListener: (() => Promise<void>) | undefined;
    void sarahLiveControl.addOrbTapListener(() => {
      if (!disposed) setOpen(true);
    }).then((handle) => {
      if (disposed) void handle.remove();
      else removeListener = () => handle.remove();
    }).catch(() => undefined);
    return () => {
      disposed = true;
      startAttemptRef.current += 1;
      if (removeListener) void removeListener();
      void connectionRef.current?.stop();
    };
  }, []);

  if (!sarahLiveControl.isNative()) return null;

  return (
    <>
      {open && <div className="fixed z-[10000] bottom-20 inset-x-3 sm:inset-x-auto sm:right-5 sm:w-[390px] rounded-2xl border border-emerald-300 dark:border-[#24554b] bg-white dark:bg-[#08231e] shadow-2xl overflow-hidden" dir="rtl">
        <div className="flex items-center gap-2 p-3 border-b border-gray-200 dark:border-[#17443c]">
          <div className="w-9 h-9 rounded-xl bg-emerald-100 dark:bg-[#123832] flex items-center justify-center text-emerald-700"><Activity className="w-5 h-5" /></div>
          <div className="min-w-0 flex-1">
            <div className="text-sm font-bold text-gray-900 dark:text-[#daf1de]">سارة لايف</div>
            <div className="text-[11px] text-gray-500 dark:text-[#8eb698]">{status === "listening" ? "تسمعك الآن" : status === "speaking" ? "ترد عليك صوتياً" : status === "executing" ? "تنفذ الأمر" : status === "connecting" ? "جاري الاتصال" : status === "error" ? "يوجد خطأ" : "جاهزة للاتصال"}</div>
          </div>
          <button type="button" onClick={() => { void stopSession(); setOpen(false); }} className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 dark:hover:bg-[#123832]" aria-label="إغلاق سارة لايف"><X className="w-4 h-4" /></button>
        </div>
        <div className="max-h-64 min-h-28 overflow-y-auto p-3 space-y-2">
          {lines.length === 0 && <p className="text-xs text-gray-500 dark:text-[#8eb698] text-center py-5">ابدأ المحادثة الصوتية، واحكِ لسارة ما تريدها أن تراه أو تفعله.</p>}
          {lines.map((line) => <div key={line.id} className={line.source === "user" ? "flex justify-start" : "flex justify-end"}>
            <div className={line.source === "user" ? "max-w-[88%] rounded-2xl rounded-tr-sm bg-gray-100 dark:bg-[#123832] px-3 py-2 text-xs text-gray-800 dark:text-[#daf1de]" : "max-w-[88%] rounded-2xl rounded-tl-sm bg-emerald-50 dark:bg-[#0b3029] px-3 py-2 text-xs text-gray-800 dark:text-[#daf1de]"}>{line.text}</div>
          </div>)}
        </div>
        {detail && <div className="px-3 pb-2 text-[10px] leading-5 text-gray-500 dark:text-[#8eb698]">{detail}</div>}
        <div className="p-3 border-t border-gray-200 dark:border-[#17443c] space-y-2">
          <div className="flex items-center gap-2">
            {!connectionRef.current
              ? <button type="button" onClick={() => void startSession()} disabled={busy} className="flex-1 rounded-xl bg-emerald-700 text-white text-xs font-semibold px-3 py-2.5 disabled:opacity-50"><Mic className="inline w-4 h-4 ml-1" />ابدأ المحادثة المباشرة</button>
              : <>
                <button type="button" onClick={() => { const next = !muted; connectionRef.current?.setMuted(next); setMuted(next); }} className="rounded-xl border border-gray-300 dark:border-[#24554b] px-3 py-2 text-xs text-gray-700 dark:text-[#daf1de]">{muted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}</button>
                <button type="button" onClick={() => { const next = !screenVisionOn; if (next) connectionRef.current?.startScreenVision(); else connectionRef.current?.stopScreenVision(); setScreenVisionOn(next); }} className={screenVisionOn ? "rounded-xl border border-emerald-500 bg-emerald-50 dark:bg-[#123832] px-3 py-2 text-xs text-emerald-700 dark:text-[#daf1de]" : "rounded-xl border border-gray-300 dark:border-[#24554b] px-3 py-2 text-xs text-gray-700 dark:text-[#daf1de]"}>{screenVisionOn ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}</button>
                <button type="button" onClick={() => void stopSession()} disabled={busy} className="flex-1 rounded-xl bg-red-600 text-white text-xs font-semibold px-3 py-2 disabled:opacity-50"><PhoneOff className="inline w-4 h-4 ml-1" />إنهاء الجلسة</button>
              </>}
          </div>
          <div className="flex items-center gap-2">
            <input value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void sendText(); }} disabled={!connectionRef.current} placeholder="اكتب رسالة لسارة..." className="min-w-0 flex-1 rounded-xl border border-gray-300 dark:border-[#24554b] bg-white dark:bg-[#0b3029] px-3 py-2 text-xs text-gray-900 dark:text-[#daf1de] disabled:opacity-50" />
            <button type="button" onClick={() => void sendText()} disabled={!connectionRef.current || !draft.trim()} className="rounded-xl bg-emerald-700 p-2 text-white disabled:opacity-40"><Send className="w-4 h-4" /></button>
          </div>
          <p className="text-[10px] leading-4 text-gray-500 dark:text-[#8eb698]">الصوت مباشر عبر WebRTC. زر العين يشارك صورة الشاشة كل ثانية بعد طلبك؛ إغلاق اللوحة ينهي الصوت ويوقف المشاركة.</p>
        </div>
        <audio ref={audioRef} autoPlay playsInline className="hidden" />
      </div>}
    </>
  );
};

export default SarahLiveFloatingAssistant;
