import React, { useEffect, useRef, useState } from "react";
import { ArrowUp, Mic, X } from "lucide-react";
import { useI18n } from "../../i18n/i18nContext";
import type { UserSession } from "../../services/auth/authService";
import SarahAvatar from "../pages/SarahAvatar";

type Props = {
  userSession: UserSession | null;
  currentPath: string;
  onNavigate: (path: string) => void;
};

type Position = { right: number; bottom: number };
type DragState = { active: boolean; pointerId: number; startX: number; startY: number; originRight: number; originBottom: number; moved: boolean };

const STORAGE_KEY = "sarah_floating_assistant_position_v1";

const SarahFloatingAssistant: React.FC<Props> = ({ userSession, currentPath, onNavigate }) => {
  const { locale } = useI18n();
  const canUse = Boolean(userSession && (
    String(userSession.role || "").toUpperCase().replace(/\s+/g, "_") === "SUPER_ADMIN"
    || userSession.permissions?.includes("ai:use")
  ));
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState("");
  const [position, setPosition] = useState<Position>(() => {
    try {
      const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (Number.isFinite(value?.right) && Number.isFinite(value?.bottom)) {
        return { right: Math.max(8, Math.min(320, value.right)), bottom: Math.max(80, Math.min(360, value.bottom)) };
      }
    } catch { /* Keep safe default position. */ }
    return { right: 18, bottom: 108 };
  });
  const dragRef = useRef<DragState>({ active: false, pointerId: -1, startX: 0, startY: 0, originRight: 18, originBottom: 108, moved: false });
  const skipClickRef = useRef(false);
  const path = currentPath.split(/[?#]/)[0];
  const onSarahPage = path === "/app/sarah";

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(position)); } catch { /* Position is optional convenience only. */ }
  }, [position]);

  if (!canUse) return null;

  const onPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 && event.pointerType !== "touch") return;
    dragRef.current = {
      active: true,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originRight: position.right,
      originBottom: position.bottom,
      moved: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag.active || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (Math.abs(dx) + Math.abs(dy) > 7) drag.moved = true;
    if (!drag.moved) return;
    const maxRight = Math.max(8, window.innerWidth - 68);
    const maxBottom = Math.max(84, window.innerHeight - 84);
    setPosition({
      right: Math.max(8, Math.min(maxRight, drag.originRight - dx)),
      bottom: Math.max(84, Math.min(maxBottom, drag.originBottom - dy)),
    });
  };

  const onPointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (dragRef.current.pointerId !== event.pointerId) return;
    skipClickRef.current = dragRef.current.moved;
    dragRef.current.active = false;
  };

  const toggleExpanded = () => {
    if (skipClickRef.current) { skipClickRef.current = false; return; }
    setExpanded((value) => !value);
  };

  const openSarahWithDraft = () => {
    const clean = draft.trim();
    if (onSarahPage) {
      window.dispatchEvent(new CustomEvent("sarah-quick-prompt", { detail: { draft: clean } }));
    } else {
      onNavigate(clean
        ? `/app/sarah?sarahDraft=${encodeURIComponent(clean)}`
        : "/app/sarah");
    }
    setDraft("");
    setExpanded(false);
  };

  const openSarahVoice = () => {
    if (onSarahPage) window.dispatchEvent(new Event("sarah-open-voice"));
    else onNavigate("/app/sarah?sarahVoice=1");
    setExpanded(false);
  };

  return (
    <div className="fixed z-[90]" style={{ right: position.right, bottom: position.bottom }}>
      {expanded && <section
        dir={locale === "ar" ? "rtl" : "ltr"}
        aria-label={locale === "en" ? "Sarah quick assistant" : "مساعد سارة السريع"}
        className="absolute bottom-[58px] right-0 flex w-[min(88vw,340px)] flex-col gap-3 rounded-[26px] border border-emerald-200/80 bg-white/95 p-4 shadow-[0_18px_55px_rgba(5,45,38,0.22)] backdrop-blur-xl dark:border-[#24554b] dark:bg-[#082622]/95"
      >
        <div className="flex items-center gap-2">
          <SarahAvatar size="sm" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-bold text-gray-900 dark:text-[#daf1de]">{locale === "en" ? "Sarah" : "سارة"}</div>
            <div className="text-[10px] text-gray-500">{locale === "en" ? "Your assistant, wherever you are in the app" : "مساعدتك من أي صفحة داخل التطبيق"}</div>
          </div>
          <button type="button" onClick={() => setExpanded(false)} aria-label={locale === "en" ? "Collapse" : "تصغير"} className="grid h-8 w-8 place-items-center rounded-full text-gray-500 hover:bg-gray-100 dark:hover:bg-white/10"><X className="h-4 w-4" /></button>
        </div>
        <textarea
          rows={2}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && draft.trim()) {
              event.preventDefault();
              openSarahWithDraft();
            }
          }}
          placeholder={locale === "en" ? "Ask Sarah anything..." : "اكتب طلبك لسارة..."}
          aria-label={locale === "en" ? "Message Sarah" : "رسالتك لسارة"}
          className="max-h-28 min-h-16 w-full resize-y rounded-2xl border border-gray-200 bg-gray-50/90 px-3 py-2.5 text-sm leading-6 text-gray-800 outline-none transition focus:border-emerald-500 dark:border-[#24554b] dark:bg-[#041b18] dark:text-[#daf1de]"
        />
        <div className="flex items-center justify-between gap-2">
          <button type="button" onClick={openSarahVoice} className="inline-flex items-center gap-2 rounded-full border border-emerald-200 px-3 py-2 text-xs font-semibold text-emerald-800 transition hover:bg-emerald-50 dark:border-[#24554b] dark:text-emerald-200 dark:hover:bg-[#0c312b]">
            <Mic className="h-4 w-4" /> {locale === "en" ? "Voice" : "صوت"}
          </button>
          <button type="button" onClick={openSarahWithDraft} disabled={!draft.trim()} className="grid h-10 w-10 place-items-center rounded-full bg-gradient-to-br from-emerald-600 to-teal-700 text-white shadow-md transition hover:scale-105 disabled:opacity-40" aria-label={locale === "en" ? "Send to Sarah" : "إرسال لسارة"}>
            <ArrowUp className="h-5 w-5" />
          </button>
        </div>
      </section>}
      <button
        type="button"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onClick={toggleExpanded}
        aria-label={locale === "en" ? "Move or open Sarah assistant" : "تحريك أو فتح مساعد سارة"}
        title={locale === "en" ? "Sarah assistant" : "مساعد سارة"}
        className="grid h-16 w-16 touch-none place-items-center rounded-full border border-white/70 bg-white/85 shadow-[0_10px_30px_rgba(4,60,50,0.24)] backdrop-blur-md transition hover:scale-105 active:scale-95 dark:border-[#2d655a] dark:bg-[#082622]/90"
      >
        <SarahAvatar size="lg" />
      </button>
    </div>
  );
};

export default SarahFloatingAssistant;
