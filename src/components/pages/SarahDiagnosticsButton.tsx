import React, { useEffect, useState } from "react";
import { Bug, Copy, Trash2, X } from "lucide-react";
import { useI18n } from "../../i18n/i18nContext";
import { clearSarahDiagnostics, readSarahDiagnostics, type SarahDiagnosticEntry } from "../../services/ai/sarahDiagnosticsJournal";

const SarahDiagnosticsButton: React.FC = () => {
  const { locale, dir } = useI18n();
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<SarahDiagnosticEntry[]>([]);
  const [copyStatus, setCopyStatus] = useState("");

  const refresh = () => setEntries(readSarahDiagnostics());
  useEffect(() => {
    refresh();
    const handle = () => refresh();
    window.addEventListener("sarah-diagnostics-updated", handle);
    window.addEventListener("storage", handle);
    return () => {
      window.removeEventListener("sarah-diagnostics-updated", handle);
      window.removeEventListener("storage", handle);
    };
  }, []);

  const copyDiagnostics = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(entries, null, 2));
      setCopyStatus(locale === "en" ? "Copied" : "تم النسخ");
    } catch {
      setCopyStatus(locale === "en" ? "Copy unavailable" : "تعذر النسخ");
    }
  };

  return (
    <>
      <button type="button" onClick={() => { setOpen(true); refresh(); }} aria-label={locale === "en" ? "Sarah diagnostics" : "تشخيص سارة"} title={locale === "en" ? "Sarah diagnostics" : "سجل أخطاء سارة"} className="rounded-xl p-2.5 text-gray-500 transition hover:bg-gray-100 dark:hover:bg-[#0c312b]">
        <Bug className="h-5 w-5" />
      </button>
      {open && <div className="fixed inset-0 z-[150] flex items-end justify-center bg-black/45 p-2 sm:items-center sm:p-5" onClick={() => setOpen(false)}>
        <section dir={dir} role="dialog" aria-modal="true" aria-label={locale === "en" ? "Sarah diagnostic log" : "سجل تشخيص سارة"} onClick={(event) => event.stopPropagation()} className="flex max-h-[82dvh] w-full max-w-2xl flex-col overflow-hidden rounded-[26px] border border-gray-200 bg-white shadow-2xl dark:border-[#24554b] dark:bg-[#061f1c]">
          <header className="flex items-center gap-2 border-b border-gray-200 px-4 py-3 dark:border-[#24554b]">
            <Bug className="h-5 w-5 text-emerald-600" />
            <div className="min-w-0 flex-1">
              <div className="font-bold">{locale === "en" ? "Sarah diagnostics" : "تشخيص سارة"}</div>
              <div className="text-[10px] text-gray-500">{locale === "en" ? "Local, redacted technical events" : "أحداث تقنية منقّحة ومحفوظة على هذا الجهاز"}</div>
            </div>
            <button type="button" onClick={() => void copyDiagnostics()} className="inline-flex items-center gap-1 rounded-lg px-2 py-2 text-xs hover:bg-gray-100 dark:hover:bg-white/10"><Copy className="h-4 w-4" />{locale === "en" ? "Export" : "تصدير"}</button>
            <button type="button" onClick={() => { clearSarahDiagnostics(); refresh(); }} aria-label={locale === "en" ? "Clear log" : "مسح السجل"} className="rounded-lg p-2 text-gray-500 hover:bg-gray-100 dark:hover:bg-white/10"><Trash2 className="h-4 w-4" /></button>
            <button type="button" onClick={() => setOpen(false)} aria-label={locale === "en" ? "Close" : "إغلاق"} className="rounded-lg p-2 text-gray-500 hover:bg-gray-100 dark:hover:bg-white/10"><X className="h-4 w-4" /></button>
          </header>
          {copyStatus && <div className="px-4 pt-2 text-xs text-emerald-700 dark:text-emerald-300">{copyStatus}</div>}
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
            {!entries.length && <p className="py-10 text-center text-sm text-gray-500">{locale === "en" ? "No recorded errors or diagnostic events." : "لا توجد أخطاء أو أحداث تشخيص مسجلة حالياً."}</p>}
            {entries.map((entry) => <article key={entry.id} className="rounded-xl border border-gray-200/80 p-3 dark:border-[#24554b]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-xs font-bold text-rose-600 dark:text-rose-300">{entry.code}</span>
                <time className="text-[10px] text-gray-400" dir="ltr">{new Date(entry.timestamp).toLocaleString(locale === "en" ? "en" : "ar")}</time>
              </div>
              <div className="mt-1 text-[10px] text-gray-500">{entry.stage}</div>
              {entry.detail && <p className="mt-2 break-words text-xs leading-5 text-gray-700 dark:text-gray-300">{entry.detail}</p>}
            </article>)}
          </div>
          <footer className="border-t border-gray-200 px-4 py-2 text-[10px] leading-5 text-gray-500 dark:border-[#24554b]">
            {locale === "en" ? "Credentials, tokens, phone numbers and BIN values are redacted. The log stays on this device until cleared." : "يتم تنقيح الرموز السرية وأرقام الهاتف وBIN. السجل محلي على هذا الجهاز حتى تمسحه."}
          </footer>
        </section>
      </div>}
    </>
  );
};

export default SarahDiagnosticsButton;
