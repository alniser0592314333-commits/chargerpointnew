import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowRight, CheckCheck, CircleAlert, LoaderCircle, MessageCircle, RefreshCw, ShieldCheck } from "lucide-react";
import { useI18n } from "../../i18n/i18nContext";
import {
  whatsappRecoveryInboxService,
  type WhatsAppRecoveryConversation,
  type WhatsAppRecoveryMessage,
} from "../../services/whatsapp/whatsappRecoveryInboxService";

type Props = { onBack?: () => void };
const statusLabel = (status: string, ar: boolean) => {
  const labels: Record<string, [string, string]> = {
    PENDING: ["بانتظار الإرسال", "Pending"],
    ACCEPTED: ["قبلت Meta الطلب", "Accepted by Meta"],
    SENT: ["تم الإرسال", "Sent"],
    PARTIAL: ["إرسال جزئي", "Partially sent"],
    DELIVERED: ["تم التسليم", "Delivered"],
    READ: ["تمت القراءة", "Read"],
    FAILED: ["فشل الإرسال", "Failed"],
    MANUAL_REVIEW: ["تحويل للمراجعة اليدوية", "Manual review"],
  };
  return labels[status]?.[ar ? 0 : 1] || status;
};
const formatDate = (value: string | null, locale: string) => value
  ? new Intl.DateTimeFormat(locale === "ar" ? "ar-PS" : "en", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value))
  : "—";

export const WhatsAppRecoveryInboxPage: React.FC<Props> = ({ onBack }) => {
  const { locale, isRTL } = useI18n();
  const ar = locale === "ar";
  const [conversations, setConversations] = useState<WhatsAppRecoveryConversation[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<WhatsAppRecoveryMessage[]>([]);
  const [selectedCustomer, setSelectedCustomer] = useState<{ name: string | null; phone: string | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async (keepSelection = true) => {
    setLoading(true);
    setError("");
    try {
      const rows = await whatsappRecoveryInboxService.list();
      setConversations(rows);
      const nextId = keepSelection && selectedId && rows.some((row) => row.id === selectedId)
        ? selectedId : rows[0]?.id || null;
      setSelectedId(nextId);
      if (nextId) {
        setDetailLoading(true);
        const detail = await whatsappRecoveryInboxService.messages(nextId);
        setMessages(detail.messages || []);
        setSelectedCustomer({ name: detail.conversation.customerName, phone: detail.conversation.customerPhone });
      } else {
        setMessages([]);
        setSelectedCustomer(null);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "WHATSAPP_INBOX_UNAVAILABLE");
    } finally {
      setDetailLoading(false);
      setLoading(false);
    }
  }, [selectedId]);

  const openConversation = async (row: WhatsAppRecoveryConversation) => {
    setSelectedId(row.id);
    setDetailLoading(true);
    setError("");
    try {
      const detail = await whatsappRecoveryInboxService.messages(row.id);
      setMessages(detail.messages || []);
      setSelectedCustomer({ name: detail.conversation.customerName, phone: detail.conversation.customerPhone });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "WHATSAPP_INBOX_UNAVAILABLE");
    } finally {
      setDetailLoading(false);
    }
  };

  useEffect(() => { void refresh(); }, [refresh]);
  const selected = useMemo(() => conversations.find((row) => row.id === selectedId) || null, [conversations, selectedId]);

  return (
    <div className="mx-auto max-w-6xl px-3 sm:px-5 pb-24 space-y-4" dir={isRTL ? "rtl" : "ltr"}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          {onBack && <button type="button" onClick={onBack} className="rounded-xl p-2 hover:bg-gray-100 dark:hover:bg-white/5" aria-label={ar ? "رجوع" : "Back"}><ArrowRight className="w-5 h-5" /></button>}
          <div className="min-w-0">
            <h1 className="text-xl font-bold text-gray-900 dark:text-[#daf1de]">{ar ? "محادثات استعادة الحساب" : "Account recovery conversations"}</h1>
            <p className="text-xs text-gray-500 dark:text-[#8eb698] mt-1">{ar ? "سجل أكواد الاستعادة وحالات تسليمها فقط. لا يوجد إرسال رسائل حرة." : "Recovery-code history and delivery states only. Free-form messaging is disabled."}</p>
          </div>
        </div>
        <button type="button" onClick={() => void refresh()} disabled={loading} className="shrink-0 rounded-xl border border-gray-200 dark:border-[#17443c] p-2.5 text-gray-600 dark:text-[#daf1de] disabled:opacity-50" aria-label={ar ? "تحديث" : "Refresh"}>
          {loading ? <LoaderCircle className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-[minmax(260px,0.9fr)_minmax(0,1.5fr)] gap-3 min-h-[560px]">
        <section className="rounded-2xl border border-gray-200 dark:border-[#17443c] bg-white dark:bg-[#082a25] overflow-hidden">
          <div className="px-4 py-3 border-b border-gray-100 dark:border-[#17443c] flex items-center justify-between">
            <span className="font-semibold text-sm text-gray-800 dark:text-[#daf1de]">{ar ? "الزبائن" : "Customers"}</span>
            <span className="text-xs text-gray-500 tabular-nums">{conversations.length}</span>
          </div>
          <div className="divide-y divide-gray-100 dark:divide-[#123832]">
            {loading && conversations.length === 0 && <div className="p-6 text-center text-sm text-gray-500"><LoaderCircle className="w-5 h-5 animate-spin mx-auto mb-2" />{ar ? "جارٍ تحميل المحادثات..." : "Loading conversations..."}</div>}
            {!loading && conversations.length === 0 && <div className="p-8 text-center text-sm text-gray-500"><MessageCircle className="w-8 h-8 mx-auto mb-2 opacity-40" />{ar ? "لا توجد محادثات استعادة حتى الآن." : "No recovery conversations yet."}</div>}
            {conversations.map((row) => (
              <button key={row.id} type="button" onClick={() => void openConversation(row)} className={`w-full text-start p-3.5 hover:bg-emerald-50/60 dark:hover:bg-[#0b342d] transition-colors ${selectedId === row.id ? "bg-emerald-50 dark:bg-[#0b342d]" : ""}`}>
                <div className="flex items-center gap-2">
                  <div className="w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 flex items-center justify-center shrink-0"><MessageCircle className="w-5 h-5" /></div>
                  <div className="min-w-0 flex-1">
                    <div className="flex justify-between gap-2"><span className="font-semibold text-sm text-gray-900 dark:text-[#daf1de] truncate">{row.customerName || (ar ? "زبون بدون اسم" : "Unnamed customer")}</span><span className="text-[10px] text-gray-400 shrink-0">{formatDate(row.lastMessageAt, locale)}</span></div>
                    <p className="text-xs text-gray-500 dark:text-[#8eb698] truncate mt-1" dir="ltr">{row.customerPhone || "—"}</p>
                    <p className="text-xs text-gray-500 dark:text-[#8eb698] truncate mt-1">{row.lastMessage ? statusLabel(row.lastMessage.deliveryStatus, ar) : (ar ? "لا توجد رسائل" : "No messages")}</p>
                  </div>
                </div>
              </button>
            ))}
          </div>
        </section>

        <section className="rounded-2xl border border-gray-200 dark:border-[#17443c] bg-white dark:bg-[#082a25] overflow-hidden flex flex-col min-h-[560px]">
          {selected ? (
            <>
              <header className="px-4 py-3 border-b border-gray-100 dark:border-[#17443c] flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 flex items-center justify-center"><MessageCircle className="w-5 h-5" /></div>
                <div className="min-w-0">
                  <div className="font-bold text-sm text-gray-900 dark:text-[#daf1de] truncate">{selectedCustomer?.name || selected.customerName || (ar ? "زبون" : "Customer")}</div>
                  <div className="text-xs text-gray-500 dark:text-[#8eb698]" dir="ltr">{selectedCustomer?.phone || selected.customerPhone || "—"}</div>
                </div>
                <div className="ms-auto text-[10px] rounded-full px-2 py-1 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300">{ar ? "استعادة الحساب" : "Account recovery"}</div>
              </header>
              <div className="flex-1 p-4 sm:p-6 space-y-3 bg-[#f4f7f5] dark:bg-[#061f1c]">
                {detailLoading && <div className="text-center text-xs text-gray-500"><LoaderCircle className="w-4 h-4 animate-spin inline me-2" />{ar ? "جارٍ تحميل السجل..." : "Loading history..."}</div>}
                {!detailLoading && messages.length === 0 && <div className="text-center text-sm text-gray-500 py-10">{ar ? "لا يوجد سجل لهذه المحادثة." : "No messages in this conversation."}</div>}
                {messages.map((message) => (
                  <div key={message.id} className={`max-w-[88%] rounded-2xl px-3.5 py-3 shadow-sm ${message.direction === "OUTBOUND" ? "ms-auto bg-[#d9fdd3] dark:bg-[#164b38] text-gray-900 dark:text-[#e5f7e8]" : "me-auto bg-white dark:bg-[#10342d] text-gray-800 dark:text-[#daf1de]"}`}>
                    <div className="text-sm leading-6">{message.body}</div>
                    <div className="mt-2 flex items-center justify-end gap-2 text-[10px] opacity-70">
                      <span>{formatDate(message.created_at, locale)}</span>
                      {message.direction === "OUTBOUND" && <><span>{statusLabel(message.delivery_status, ar)}</span>{message.delivery_status === "DELIVERED" || message.delivery_status === "READ" ? <CheckCheck className="w-3.5 h-3.5" /> : message.delivery_status === "FAILED" ? <CircleAlert className="w-3.5 h-3.5" /> : <ShieldCheck className="w-3.5 h-3.5" />}</>}
                    </div>
                  </div>
                ))}
              </div>
              <footer className="px-4 py-3 border-t border-gray-100 dark:border-[#17443c] text-[11px] text-gray-500 dark:text-[#8eb698]">
                {ar ? "هذه مساحة سجل استعادة فقط. لا يمكن كتابة رسائل أو إرسال محتوى يدوي من هنا." : "Recovery history only. Manual composition and free-form sending are disabled."}
              </footer>
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center text-sm text-gray-500 p-6">{ar ? "اختر زبوناً لعرض المحادثة." : "Select a customer to view the conversation."}</div>
          )}
        </section>
      </div>
      {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 dark:bg-red-950/20 p-3 text-xs text-red-700 dark:text-red-300">{error}</div>}
    </div>
  );
};
