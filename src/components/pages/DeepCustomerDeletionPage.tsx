import React, { useCallback, useEffect, useState } from "react";
import { AlertTriangle, ArrowLeft, Loader2, RefreshCw, Search, ShieldAlert, Trash2, UserRound, X } from "lucide-react";
import { useI18n } from "../../i18n/i18nContext";
import { invokeSupabaseRpc, getFreshSupabaseAuthToken } from "../../services/supabase/client";
import { config } from "../../config/env";
import { normalizeBinDigits } from "../../utils/normalizeBinDigits";
import { globalSyncBridge } from "../../infrastructure/sync/syncBridge";
import { Button } from "../ui/Button";

type CustomerOption = { id: string; name: string; phone?: string | null; status?: string | null; is_active?: boolean; created_at?: string };

type Preview = {
  found: boolean;
  already_deleted?: boolean;
  customer?: { id: string; name: string; phone?: string | null; status?: string | null };
  counts?: Record<string, number>;
  blockers?: string[];
  preview_hash?: string;
  shared_change_feed?: { shared_records?: number; safely_separable?: number; blocked_records?: number; strategy?: string };
};

type DeleteResult = {
  ok: boolean;
  deleted?: boolean;
  already_deleted?: boolean;
  deleted_counts?: Record<string, number>;
  pending_storage_cleanup?: number;
};

const labels: Record<string, [string, string]> = {
  orders: ["الطلبات", "Orders"],
  order_items: ["عناصر الطلبات", "Order items"],
  payments: ["الدفعات", "Payments"],
  financial_ledger: ["القيود المالية", "Financial ledger entries"],
  goals: ["الأهداف", "Goals"],
  goal_requests: ["طلبات الأهداف", "Goal requests"],
  qr_tokens: ["رموز QR", "QR tokens"],
  payment_allocations: ["توزيعات الدفعات", "Payment allocations"],
  account_records: ["سجلات الحساب والدخول", "Account and login records"],
  activity_and_notifications: ["النشاط والإشعارات والطلبات", "Activity, notifications and requests"],
  wallet_accounts: ["المحافظ", "Wallet accounts"],
  wallet_transactions: ["حركات المحافظ", "Wallet transactions"],
  sarah_ai_records: ["سجلات سارة المرتبطة", "Linked Sarah AI records"],
  transfer_and_cleanup_history: ["سجلات النقل والتنظيف", "Transfer and cleanup history"],
  receipt_files: ["ملفات إيصالات الدفع", "Payment receipt files"],
};

export const DeepCustomerDeletionPage: React.FC<{ onBack: () => void; initialCustomerId?: string; initialCustomerName?: string }> = ({ onBack, initialCustomerId, initialCustomerName }) => {
  const { locale } = useI18n();
  const ar = locale === "ar";
  const [query, setQuery] = useState("");
  const [customers, setCustomers] = useState<CustomerOption[]>([]);
  const [selected, setSelected] = useState<CustomerOption | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [typedName, setTypedName] = useState("");
  const [bin, setBin] = useState("");
  const [searching, setSearching] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [storageBusy, setStorageBusy] = useState(false);
  const [storageMessage, setStorageMessage] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState<DeleteResult | null>(null);

  const loadCustomers = useCallback(async (value = "") => {
    setSearching(true);
    setError("");
    try {
      const result = await invokeSupabaseRpc<{ customers?: CustomerOption[] }>("admin_search_customers_for_deep_delete", {
        p_query: value.trim(),
      });
      if (result.error) throw new Error(result.error);
      const loadedCustomers = Array.isArray(result.data?.customers) ? result.data.customers : [];
      setCustomers(loadedCustomers);
      if (initialCustomerId) {
        const initial = loadedCustomers.find((item) => item.id === initialCustomerId);
        if (initial) setSelected(initial);
      }
    } catch (e: any) {
      setCustomers([]);
      setError(e?.message || (ar ? "تعذر تحميل العملاء." : "Could not load customers."));
    } finally {
      setSearching(false);
    }
  }, [ar, initialCustomerId]);

  useEffect(() => { void loadCustomers(initialCustomerName || ""); }, [loadCustomers, initialCustomerName]);

  const chooseCustomer = (customer: CustomerOption) => {
    setSelected(customer);
    setPreview(null);
    setSuccess(null);
    setTypedName("");
    setBin("");
    setStorageMessage("");
    setError("");
  };

  const runPreview = async () => {
    if (!selected) return;
    setPreviewing(true);
    setPreview(null);
    setSuccess(null);
    setError("");
    try {
      const result = await invokeSupabaseRpc<Preview>("admin_preview_customer_deep_delete", {
        p_customer_id: selected.id,
      });
      if (result.error) throw new Error(result.error);
      if (!result.data) throw new Error("EMPTY_PREVIEW_RESPONSE");
      setPreview(result.data);
      if (result.data.already_deleted) {
        setError(ar ? "هذا العميل محذوف بالفعل من قاعدة البيانات." : "This customer has already been deleted.");
      }
    } catch (e: any) {
      setError(e?.message || (ar ? "تعذرت معاينة بيانات العميل." : "Could not preview customer data."));
    } finally {
      setPreviewing(false);
    }
  };

  const processStorageQueue = async () => {
    setStorageBusy(true);
    setStorageMessage("");
    try {
      const auth = await getFreshSupabaseAuthToken();
      const token = auth.token;
      if (!token || !config.supabaseUrl || !config.supabaseAnonKey) {
        setStorageMessage(ar ? "تعذر الاتصال بخدمة تنظيف الملفات؛ بقيت الملفات في قائمة التنظيف الآمنة." : "Storage cleanup is not reachable; files remain in the secure cleanup queue.");
        return;
      }
      const response = await fetch(`${config.supabaseUrl.replace(/\/+$/, "")}/functions/v1/customer-deep-delete-storage`, {
        method: "POST",
        headers: {
          apikey: config.supabaseAnonKey,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok && response.status !== 207) throw new Error(data?.error || "STORAGE_CLEANUP_FAILED");
      const pending = data?.pending == null ? null : Number(data.pending);
      setStorageMessage(pending == null
        ? (ar ? `تم حذف ${data.deleted || 0} ملف، لكن تعذر التحقق من عدد الملفات المتبقية؛ أعد المحاولة.` : `${data.deleted || 0} files deleted, but the remaining queue could not be verified; retry cleanup.`)
        : pending > 0
          ? (ar ? `تم حذف ${data.deleted || 0} ملف، وما زال ${pending} ملفًا بانتظار إعادة المحاولة.` : `${data.deleted || 0} files deleted; ${pending} remain queued for retry.`)
          : (ar ? `تم تنظيف ملفات الإيصالات بنجاح (${data.deleted || 0} ملف).` : `Receipt files cleaned successfully (${data.deleted || 0} files).`));
    } catch {
      setStorageMessage(ar ? "حُذفت بيانات العميل، لكن تعذر تنظيف بعض ملفات الإيصالات الآن. بقيت في قائمة آمنة لإعادة المحاولة." : "Customer data was deleted, but some receipt files could not be removed yet. They remain queued for retry.");
    } finally {
      setStorageBusy(false);
    }
  };

  const executeDelete = async () => {
    if (!selected || !preview?.preview_hash || preview.blockers?.length) return;
    if (typedName.trim() !== String(preview.customer?.name || "").trim()) {
      setError(ar ? "اكتب اسم العميل كما يظهر تمامًا لتأكيد الحذف." : "Type the customer's exact name to confirm deletion.");
      return;
    }
    if (!/^\d{4,}$/.test(normalizeBinDigits(bin.trim()))) {
      setError(ar ? "أدخل رمز BIN صحيحًا من 4 أرقام على الأقل." : "Enter a valid numeric BIN of at least 4 digits.");
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setError(ar ? "الحذف العميق يحتاج اتصالًا مباشرًا بالإنترنت ولا يعمل أوفلاين." : "Deep deletion requires an active internet connection.");
      return;
    }

    setExecuting(true);
    setError("");
    const enteredBin = normalizeBinDigits(bin.trim());
    setBin("");
    try {
      const verified = await invokeSupabaseRpc<any>("verify_admin_bin_with_attempt_tracking", { p_bin: enteredBin });
      if (verified.error) throw new Error(verified.error);
      if (!(verified.data?.success === true || verified.data?.verified === true)) {
        throw new Error(verified.data?.error || "BIN_VERIFICATION_FAILED");
      }

      const result = await invokeSupabaseRpc<DeleteResult>("admin_execute_customer_deep_delete", {
        p_customer_id: selected.id,
        p_preview_hash: preview.preview_hash,
      });
      if (result.error) throw new Error(result.error);
      const deleteResult = result.data;
      if (!deleteResult || deleteResult.ok !== true) throw new Error("CUSTOMER_DEEP_DELETE_NOT_CONFIRMED");
      setSuccess(deleteResult);
      setPreview(null);
      setSelected(null);
      setTypedName("");
      await globalSyncBridge.requestLatestDataReload().catch((syncError) => {
        console.warn("Deep customer deletion committed; local pull will retry on the next sync cycle.", syncError);
      });
      await processStorageQueue();
      if (initialCustomerId) {
        // The customer detail that launched this flow no longer exists. Return
        // to the customer directory after the committed delete and cleanup attempt.
        onBack();
        return;
      }
      await loadCustomers(query);
    } catch (e: any) {
      const message = String(e?.message || "");
      const isStatementTimeout = message.includes("57014") || /statement timeout|canceling statement/i.test(message);
      if (isStatementTimeout) {
        // The delete RPC is one PostgreSQL transaction. A statement timeout aborts
        // that transaction, so do not leave a stale preview/hash on screen.
        setPreview(null);
        setTypedName("");
        setBin("");
        setError(ar
          ? "أوقفت قاعدة البيانات العملية بسبب انتهاء مهلة التنفيذ. لم تُعتمد عملية الحذف لأن التنفيذ معاملة واحدة. أعد المعاينة ثم حاول مرة أخرى."
          : "The database stopped the operation because it exceeded the execution time limit. The deletion transaction was rolled back. Refresh the preview before trying again.");
      } else {
        setError(message || (ar ? "تعذر إكمال الحذف العميق." : "Deep deletion failed."));
      }
    } finally {
      setBin("");
      setExecuting(false);
    }
  };

  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 pb-24 space-y-5" dir={ar ? "rtl" : "ltr"}>
      <header className="flex items-center gap-3 pt-2">
        <button type="button" onClick={onBack} className="w-9 h-9 rounded-xl border border-gray-200 dark:border-[#17463e] flex items-center justify-center">
          <ArrowLeft className="w-4 h-4" />
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-bold text-gray-900 dark:text-[#daf1de]">{ar ? "حذف عميق للعملاء" : "Deep customer deletion"}</h1>
          <p className="text-xs text-gray-500 dark:text-[#8eb698] mt-1">{ar ? "حذف نهائي لبيانات العميل وكل سجلاته المرتبطة" : "Permanently erase a customer and their linked records"}</p>
        </div>
        <ShieldAlert className="w-6 h-6 text-red-500" />
      </header>

      <div className="rounded-2xl border border-red-300/70 dark:border-red-900/70 bg-red-50/70 dark:bg-red-950/20 p-3 text-sm text-red-900 dark:text-red-200">
        {ar
          ? "عملية نهائية لا يمكن التراجع عنها. تحذف الطلبات والدفعات والأرصدة والقيود والأهداف والحساب والرموز والإشعارات وسجلات النشاط. تبقى فقط أحداث حذف تقنية مجهولة بالمعرّفات اللازمة لمزامنة الأجهزة ومنع رجوع النسخة القديمة. النسخ الاحتياطية التاريخية لدى مزود الاستضافة تخضع لسياسة الاحتفاظ الخاصة به ولا تُمحى بهذه العملية."
          : "This is permanent and cannot be undone. It removes orders, payments, balances, ledger entries, goals, login accounts, QR tokens, notifications and activity. Only minimal opaque delete events remain so offline devices can sync the deletion and cannot resurrect stale data. Provider-level historical backups are outside this operation and follow the hosting provider's retention policy."}
      </div>

      <section className="rounded-2xl border border-gray-200 dark:border-[#17463e] bg-white dark:bg-[#08231f] p-4 space-y-3">
        <h2 className="font-bold text-gray-900 dark:text-[#daf1de]">{ar ? "ابحث عن العميل" : "Find a customer"}</h2>
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void loadCustomers(query); }}>
          <div className="relative flex-1">
            <Search className="absolute start-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={ar ? "الاسم أو رقم الهاتف..." : "Name or phone number..."} className="w-full rounded-xl border border-gray-200 dark:border-[#28574e] bg-transparent py-2.5 ps-9 pe-9 text-sm outline-none" />
            {query && <button type="button" onClick={() => { setQuery(""); void loadCustomers(""); }} className="absolute end-3 top-1/2 -translate-y-1/2"><X className="w-4 h-4" /></button>}
          </div>
          <Button type="submit" variant="outline" disabled={searching}>{searching ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}</Button>
        </form>
        <div className="divide-y divide-gray-100 dark:divide-[#17463e]">
          {customers.map((customer) => (
            <button key={customer.id} type="button" onClick={() => chooseCustomer(customer)} className={`w-full text-start flex items-center gap-3 py-3 px-2 rounded-lg ${selected?.id === customer.id ? "bg-red-50 dark:bg-red-950/20" : "hover:bg-gray-50 dark:hover:bg-[#0b312b]"}`}>
              <UserRound className="w-5 h-5 text-gray-500 shrink-0" />
              <span className="flex-1 min-w-0">
                <span className="block text-sm font-semibold text-gray-900 dark:text-[#daf1de] truncate">{customer.name}</span>
                <span className="block text-xs text-gray-500 dark:text-[#8eb698]">{customer.phone || (ar ? "دون هاتف" : "No phone")} · {customer.is_active === false ? (ar ? "غير نشط" : "Inactive") : (ar ? "نشط" : "Active")}</span>
              </span>
              {selected?.id === customer.id && <span className="text-xs text-red-600 dark:text-red-300">{ar ? "محدد" : "Selected"}</span>}
            </button>
          ))}
          {!searching && customers.length === 0 && <p className="py-5 text-center text-sm text-gray-500">{ar ? "لا توجد نتائج." : "No customers found."}</p>}
        </div>
      </section>

      {selected && (
        <section className="rounded-2xl border border-gray-200 dark:border-[#17463e] bg-white dark:bg-[#08231f] p-4 space-y-3">
          <div>
            <div className="text-xs text-gray-500">{ar ? "العميل المحدد" : "Selected customer"}</div>
            <div className="font-bold text-gray-900 dark:text-[#daf1de]">{selected.name}</div>
            {selected.phone && <div className="text-xs text-gray-500">{selected.phone}</div>}
          </div>
          <Button type="button" onClick={runPreview} disabled={previewing || executing}>
            {previewing ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            {ar ? "معاينة كل البيانات المرتبطة" : "Preview all linked data"}
          </Button>
        </section>
      )}

      {preview?.customer && (
        <section className="rounded-2xl border border-gray-300 dark:border-[#28574e] bg-gray-50 dark:bg-[#061c18] p-4 space-y-4">
          <div>
            <h2 className="font-bold text-gray-900 dark:text-[#daf1de]">{ar ? "ملخص ما سيُحذف" : "Deletion preview"}</h2>
            <p className="text-sm text-gray-600 dark:text-[#a9d4b4] mt-1">{preview.customer.name} · {preview.customer.phone || (ar ? "دون رقم هاتف" : "No phone number")}</p>
          </div>
          <div className="grid grid-cols-2 gap-2">
            {Object.entries(preview.counts || {}).map(([key, count]) => (
              <div key={key} className="rounded-xl bg-white dark:bg-[#08231f] p-3">
                <div className="text-xs text-gray-500">{labels[key]?.[ar ? 0 : 1] || key}</div>
                <div className="text-xl font-bold tabular-nums text-gray-900 dark:text-[#daf1de]">{count}</div>
              </div>
            ))}
          </div>
          {preview.shared_change_feed && Number(preview.shared_change_feed.shared_records || 0) > 0 && (
            <div className="rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/20 p-3 text-sm text-amber-900 dark:text-amber-200 space-y-1">
              <div className="font-bold">{ar ? "تحليل سجلات المزامنة المشتركة" : "Shared sync-record analysis"}</div>
              <p>{ar
                ? `سجلات مشتركة: ${preview.shared_change_feed.shared_records} · يمكن عزلها بأمان: ${preview.shared_change_feed.safely_separable || 0} · تحتاج مراجعة: ${preview.shared_change_feed.blocked_records || 0}`
                : `Shared records: ${preview.shared_change_feed.shared_records} · Safe to separate: ${preview.shared_change_feed.safely_separable || 0} · Require review: ${preview.shared_change_feed.blocked_records || 0}`}</p>
              <p className="text-xs opacity-80">{ar
                ? "سيُحذف سجل العميل المحدد فقط، وتُحفظ أحداث العميل الآخر بعد إزالة الإشارات التي تكشف هوية العميل المحذوف. أي نمط غير معروف يوقف العملية."
                : "Only the selected customer's events are removed. The other customer's events are retained after scrubbing references to the deleted customer. Unknown patterns block deletion."}</p>
            </div>
          )}
          {preview.blockers?.length ? (
            <div className="rounded-xl border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/30 p-3 text-sm text-red-700 dark:text-red-300 space-y-1">
              <div className="font-bold flex items-center gap-2"><AlertTriangle className="w-4 h-4" />{ar ? "الحذف متوقف لحماية البيانات" : "Deletion blocked to protect data"}</div>
              {preview.blockers.map((item, index) => <p key={index}>{item}</p>)}
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-xs text-gray-600 dark:text-[#a9d4b4]">{ar ? "للتأكيد، اكتب اسم العميل كما يظهر أعلاه ثم أدخل BIN. سيتم حذف البيانات في معاملة واحدة؛ إذا فشل أي جزء فلن يُنفذ الحذف." : "To confirm, type the exact customer name above and enter your BIN. Database deletion runs in one transaction; any failure rolls back the entire deletion."}</p>
              <input value={typedName} onChange={(e) => setTypedName(e.target.value)} placeholder={ar ? "اكتب اسم العميل للتأكيد" : "Type customer name to confirm"} className="w-full rounded-xl border border-gray-300 dark:border-[#28574e] bg-white dark:bg-[#08231f] p-3 text-sm outline-none" />
              <input type="password" inputMode="numeric" autoComplete="off" value={bin} onChange={(e) => setBin(e.target.value)} placeholder="BIN" className="w-full rounded-xl border border-gray-300 dark:border-[#28574e] bg-white dark:bg-[#08231f] p-3 text-sm outline-none" />
              <Button type="button" variant="danger" onClick={executeDelete} disabled={executing || typedName.trim() !== preview.customer.name.trim() || !/^\d{4,}$/.test(normalizeBinDigits(bin.trim()))}>
                {executing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                {ar ? "حذف العميل وكل بياناته نهائيًا" : "Permanently delete customer and all data"}
              </Button>
            </div>
          )}
        </section>
      )}

      {success && (
        <section className="rounded-2xl border border-emerald-300 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/20 p-4 space-y-2">
          <div className="font-bold text-emerald-800 dark:text-emerald-200">{ar ? "اكتمل حذف بيانات العميل من قاعدة البيانات." : "Customer database records were deleted successfully."}</div>
          <div className="text-xs text-emerald-800 dark:text-emerald-200">{ar ? "وصل حدث الحذف إلى سجل المزامنة دون بيانات شخصية؛ ستطبقه الأجهزة الأخرى عند اتصالها." : "A data-free deletion event was added to the sync feed; other devices apply it when they reconnect."}</div>
          {storageMessage && <p className="text-xs text-emerald-800 dark:text-emerald-200">{storageMessage}</p>}
          <Button type="button" variant="outline" onClick={processStorageQueue} disabled={storageBusy}>
            {storageBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            {ar ? "إعادة محاولة تنظيف ملفات الإيصالات" : "Retry receipt file cleanup"}
          </Button>
        </section>
      )}

      {error && <div className="rounded-xl border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/20 p-3 text-sm text-red-700 dark:text-red-300">{error}</div>}
    </div>
  );
};
