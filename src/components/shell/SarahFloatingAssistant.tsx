import React, { useEffect, useRef, useState } from "react";
import { ArrowUp, Mic, Trash2, X } from "lucide-react";
import { useI18n } from "../../i18n/i18nContext";
import type { UserSession } from "../../services/auth/authService";
import SarahAvatar from "../pages/SarahAvatar";

type Props = {
  userSession: UserSession | null;
  currentPath: string;
  onNavigate: (path: string) => void;
};

type Position = { right: number; bottom: number };
type DragState = {
  active: boolean;
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  originRight: number;
  originBottom: number;
  moved: boolean;
};

const STORAGE_KEY = "sarah_floating_assistant_position_v1";
const DROP_RADIUS = 88;

const SarahFloatingAssistant: React.FC<Props> = ({ userSession, currentPath, onNavigate }) => {
  const { locale } = useI18n();
  const canUse = Boolean(userSession && (
    String(userSession.role || "").toUpperCase().replace(/\s+/g, "_") === "SUPER_ADMIN"
    || userSession.permissions?.includes("ai:use")
  ));
  const path = currentPath.split(/[?#]/)[0];
  const onSarahPage = path === "/app/sarah";
  const [visible, setVisible] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState("");
  const [showDropTarget, setShowDropTarget] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const previousPathRef = useRef(path);
  const [position, setPosition] = useState<Position>(() => {
    try {
      const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (Number.isFinite(value?.right) && Number.isFinite(value?.bottom)) {
        return { right: Math.max(8, Math.min(320, value.right)), bottom: Math.max(80, Math.min(360, value.bottom)) };
      }
    } catch { /* Keep safe default position. */ }
    return { right: 18, bottom: 108 };
  });
  const dragRef = useRef<DragState>({
    active: false, pointerId: -1, startX: 0, startY: 0, lastX: 0, lastY: 0,
    originRight: 18, originBottom: 108, moved: false,
  });
  const skipClickRef = useRef(false);

  useEffect(() => {
    const previousPath = previousPathRef.current;
    if (onSarahPage) {
      setVisible(false);
      setExpanded(false);
    } else if (previousPath === "/app/sarah") {
      // The launcher appears only after the user explicitly exits Sarah.
      setVisible(true);
    }
    previousPathRef.current = path;
  }, [path, onSarahPage]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(position)); } catch { /* Position is optional convenience only. */ }
  }, [position]);

  if (!canUse || onSarahPage || !visible) return null;

  const onPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 && event.pointerType !== "touch") return;
    dragRef.current = {
      active: true,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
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
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    if (Math.abs(dx) + Math.abs(dy) > 7) {
      drag.moved = true;
      setShowDropTarget(true);
    }
    if (!drag.moved) return;
    const maxRight = Math.max(8, window.innerWidth - 68);
    const maxBottom = Math.max(84, window.innerHeight - 84);
    setPosition({
      right: Math.max(8, Math.min(maxRight, drag.originRight - dx)),
      bottom: Math.max(84, Math.min(maxBottom, drag.originBottom - dy)),
    });
  };

  const onPointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (drag.pointerId !== event.pointerId) return;
    skipClickRef.current = drag.moved;
    drag.active = false;
    const distanceToCenter = Math.hypot(
      drag.lastX - window.innerWidth / 2,
      drag.lastY - window.innerHeight / 2,
    );
    if (drag.moved && distanceToCenter <= DROP_RADIUS) {
      setDismissing(true);
    } else {
      setShowDropTarget(false);
    }
  };

  const finishDismissAnimation = () => {
    if (!dismissing) return;
    setVisible(false);
    setExpanded(false);
    setDismissing(false);
    setShowDropTarget(false);
  };

  const toggleExpanded = () => {
    if (skipClickRef.current) { skipClickRef.current = false; return; }
    setExpanded((value) => !value);
  };

  const openSarahWithDraft = () => {
    const clean = draft.trim();
    onNavigate(clean
      ? `/app/sarah?sarahDraft=${encodeURIComponent(clean)}`
      : "/app/sarah");
    setDraft("");
    setExpanded(false);
  };

  const openSarahVoice = () => {
    onNavigate("/app/sarah?sarahVoice=1");
    setExpanded(false);
  };

  return (
    <>
      {showDropTarget && <div className="fixed inset-0 z-[89] grid place-items-center bg-black/5 pointer-events-none" aria-hidden="true">
        <div className="sarah-floating-drop-target flex flex-col items-center gap-2 rounded-3xl border border-red-300/70 bg-white/90 px-7 py-5 text-red-600 shadow-[0_16px_50px_rgba(120,30,30,.18)] backdrop-blur-md dark:border-red-800/70 dark:bg-[#201313]/90 dark:text-red-300">
          <Trash2 className="h-7 w-7" />
          <span className="text-xs font-semibold">{locale === "en" ? "Release to dismiss" : "اتركها هنا للإخفاء"}</span>
        </div>
      </div>}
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
          onAnimationEnd={finishDismissAnimation}
          onClick={toggleExpanded}
          aria-label={locale === "en" ? "Move or open Sarah assistant" : "تحريك أو فتح مساعد سارة"}
          title={locale === "en" ? "Sarah assistant" : "مساعد سارة"}
          className={`sarah-floating-assistant__trigger grid h-14 w-14 touch-none place-items-center rounded-full border border-emerald-700/25 bg-white/75 text-emerald-700 shadow-[0_8px_24px_rgba(4,60,50,0.14)] backdrop-blur-md transition hover:scale-105 active:scale-95 dark:border-[#2d655a] dark:bg-[#082622]/75 dark:text-emerald-200 ${dismissing ? "sarah-floating-assistant__trigger--dismiss" : ""}`}
        >
          <SarahAvatar size="lg" />
        </button>
      </div>
    </>
  );
};

export default SarahFloatingAssistant;
