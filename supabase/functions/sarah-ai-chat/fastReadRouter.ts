import { isPhoneDirectoryReadIntent } from "./freshReadPolicy.ts";

export type SarahFastReadRoute = {
  route: "phone_directory" | "device_catalog" | "today_orders" | "pending_payments" | "business_hours" | "jawwal_pay_recipient" | "financial_summary";
  capability: string;
  args: Record<string, unknown>;
};

const normalize = (value: string) => value.normalize("NFKC")
  .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
  .replace(/[أإآٱ]/g, "ا")
  .replace(/ى/g, "ي")
  .replace(/\s+/g, " ")
  .trim()
  .toLowerCase();

const hasReadIntent = (value: string) =>
  /(?:هات|هاتي|اعطيني|اعطني|اعرض|اظهر|جيب|جيبي|قائمة|كل|جميع|شو|ما\s+هي|ماهو|ما\s+هو|كم|عدد|show|list|get|what|how\s+many)/iu.test(value);

const hasMutationIntent = (value: string) =>
  /(?:اضف|ضيف|زيد|انشئ|انشي|سجل|اعتمد|وافق|ارفض|عدل|غير|احذف|الغ|سلم|وصل|حدث|حدّث|انقل|حول|حوّل|ادفع|اصرف|سدد|سدّد|سداد|اخصم|خصم|حسم|اعمل|نفذ|نفّذ|اغلق|افتح|شغل|فعل|فعّل|عطل|عطّل|ارسل|أرسل|ابعث|رحل|استرجع|create|add|update|edit|delete|cancel|deliver|approve|reject|change|set|pay|settle|transfer|send|mark|execute|run|close|open|activate|deactivate|refund)/iu.test(value);

/**
 * High-confidence, single-domain read routing only. Any write intent, compound
 * request, ambiguous phrasing, or unsupported read falls back to Gemini.
 * Database RPCs remain the source of truth and enforce permissions.
 */
export function resolveSarahFastReadRoute(text: string): SarahFastReadRoute | null {
  const value = normalize(text);
  if (!value || hasMutationIntent(value)) return null;

  const domainMentions = [
    /(?:هواتف|جوالات|موبايلات|phone)/iu,
    /(?:طلبات\s+(?!الدفع)|الطلبات(?!\s+الدفع)|طلب\s+اليوم|orders?|order)/iu,
    /(?:دفعات|مدفوعات|الدفع|payment)/iu,
    /(?:اجهزة|جهاز|device)/iu,
    /(?:ساعات\s*العمل|الدوام|business\s+hours)/iu,
    /(?:جوال\s*باي|jawwal\s+pay)/iu,
    /(?:ملخص\s*مالي|التقرير\s*المالي|مالية|مالي|financial\s+summary|finance\s+summary)/iu
  ].filter((pattern) => pattern.test(value)).length;
  if (domainMentions !== 1) return null;

  if (isPhoneDirectoryReadIntent(text)) {
    return { route: "phone_directory", capability: "list_customers_with_phone", args: { limit: 200, offset: 0 } };
  }

  const candidates: SarahFastReadRoute[] = [];
  if (/(?:طلبات?\s*(?:هذا\s*)?اليوم|الطلبات\s*اليوم|orders?\s+(?:for\s+)?today)/iu.test(value)
    && hasReadIntent(value)) {
    candidates.push({ route: "today_orders", capability: "get_business_day_orders", args: { business_date: "__TRUSTED_TODAY__" } });
  }
  if (/(?:الدفعات\s*المعلقة|المدفوعات\s*المعلقة|طلبات\s*الدفع\s*المعلقة|طلبات\s*الدفع\s*بانتظار\s*الموافقة|pending\s+payments?)/iu.test(value)
    && hasReadIntent(value)) {
    candidates.push({ route: "pending_payments", capability: "list_pending_payments", args: {} });
  }
  if (/(?:قائمة\s*(?:ال)?اجهزة|(?:ال)?اجهزة\s*(?:الموجودة|المسجلة)|انواع\s*(?:ال)?اجهزة|device\s+catalog|list\s+devices)/iu.test(value)
    && hasReadIntent(value)) {
    candidates.push({ route: "device_catalog", capability: "get_device_catalog", args: {} });
  }
  if (/(?:ساعات\s*العمل|الدوام|business\s+hours)/iu.test(value) && hasReadIntent(value)) {
    candidates.push({ route: "business_hours", capability: "get_business_hours_settings", args: {} });
  }
  if (/(?:رقم\s*(?:مستلم\s*)?(?:جوال\s*باي|jawwal\s*pay)|jawwal\s+pay\s+recipient)/iu.test(value)
    && hasReadIntent(value)) {
    candidates.push({ route: "jawwal_pay_recipient", capability: "get_jawwal_pay_recipient", args: {} });
  }

  if (/(?:الملخص\s*المالي|ملخص\s*مالي|التقرير\s*المالي|financial\s+summary|finance\s+summary)/iu.test(value)
    && hasReadIntent(value)) {
    candidates.push({ route: "financial_summary", capability: "get_financial_summary", args: {} });
  }

  return candidates.length === 1 ? candidates[0] : null;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const safe = (value: unknown, max = 120) =>
  typeof value === "string" && value.length <= max ? value.trim() : "";
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const money = (value: unknown) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return null;
  const amount = Math.abs(value);
  return `₪${Math.floor(amount / 100)}.${String(amount % 100).padStart(2, "0")}`;
};
const signedMoney = (value: unknown) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return null;
  const amount = Math.abs(value);
  return `${value < 0 ? "-" : ""}₪${Math.floor(amount / 100)}.${String(amount % 100).padStart(2, "0")}`;
};

/** Format only fields explicitly returned by the matching read capability. */
export function formatSarahFastReadAnswer(route: SarahFastReadRoute, value: unknown): string {
  if (route.route === "phone_directory") {
    const data = record(value) || {};
    const rows = Array.isArray(data.customers) ? data.customers : [];
    const total = count(data.total_count);
    if (data.ok === false || data.error) return "تعذر جلب أرقام الهواتف من قاعدة البيانات. لم أعرض بيانات غير مؤكدة.";
    if (rows.length === 0) return "لا يوجد حالياً عملاء غير محذوفين لديهم أرقام هواتف مسجلة.";
    const lines = rows.map((item, index) => {
      const row = record(item) || {};
      return `${index + 1}. ${safe(row.customer_name, 80) || "اسم غير متوفر"} — ${safe(row.phone, 32) || "رقم غير متوفر"}`;
    });
    let answer = `أرقام الهواتف المسجلة (${rows.length} من ${total ?? "عدد الإجمالي غير متاح"}):\n${lines.join("\n")}`;
    if (data.has_more === true) answer += `\n\nهذه الصفحة الأولى فقط؛ ما زالت هناك ${total === null ? "أرقام إضافية غير محددة العدد" : `${Math.max(0, total - rows.length)} رقم إضافي`}. أستطيع إكمال القائمة.`;
    return answer;
  }

  if (route.route === "device_catalog") {
    const data = record(value) || {};
    const devices = Array.isArray(data.devices) ? data.devices : [];
    if (data.ok !== true) return "تعذر قراءة قائمة الأجهزة من قاعدة البيانات.";
    if (!devices.length) return "قائمة الأجهزة لا تحتوي حالياً على أنواع مسجلة.";
    const lines = devices.map((item, index) => {
      const row = record(item) || {};
      const name = safe(row.name_ar, 80) || safe(row.name, 80) || safe(row.name_en, 80) || "جهاز بدون اسم";
      const price = money(row.base_price_minor);
      return `${index + 1}. ${name}${price ? ` — السعر الأساسي ${price}` : ""}`;
    });
    let answer = `الأجهزة التي ظهرت في القراءة الحالية (${count(data.count) ?? devices.length}):\n${lines.join("\n")}`;
    if (devices.length >= 100) answer += "\n\nهذه القراءة محدودة بأول 100 جهاز؛ قد توجد سجلات إضافية.";
    return answer;
  }

  if (route.route === "today_orders") {
    const data = record(value) || {};
    if (data.found === false) return `لا يوجد يوم عمل مسجل بتاريخ ${safe(data.business_date, 10) || "اليوم"}.`;
    if (data.found !== true || !Array.isArray(data.orders)) return "تعذر التحقق من طلبات اليوم من قاعدة البيانات.";
    const orders = data.orders;
    const total = count(data.order_count);
    if (!orders.length) return `يوم ${safe(data.business_date, 10)} مسجل، ولا توجد فيه طلبات.`;
    const lines = orders.map((item, index) => {
      const row = record(item) || {};
      const number = typeof row.display_number === "number" && Number.isSafeInteger(row.display_number)
        ? String(row.display_number)
        : safe(row.display_number, 24) || "رقم غير متاح";
      const customer = safe(row.customer_name, 80) || "اسم غير متوفر";
      const status = safe(row.status, 32);
      return `${number}. ${customer} — ${count(row.item_count) ?? "عدد العناصر غير متاح"} عناصر${status ? ` — ${status}` : ""}`;
    });
    let answer = `طلبات يوم ${safe(data.business_date, 10)}: ${total ?? "عدد الطلبات غير متاح"} طلب\n${lines.join("\n")}`;
    if (data.has_more === true) answer += `\n\nهذه الصفحة الأولى فقط؛ ما زالت هناك ${total === null ? "أرقام إضافية غير محددة العدد" : `${Math.max(0, total - rows.length)} رقم إضافي`}. أستطيع إكمال القائمة.`;
    return answer;
  }

  if (route.route === "pending_payments") {
    if (!Array.isArray(value)) return "تعذر قراءة الدفعات المعلقة من قاعدة البيانات.";
    if (!value.length) return "لا توجد دفعات معلقة حالياً حسب قاعدة البيانات.";
    const lines = value.map((item, index) => {
      const row = record(item) || {};
      const customer = safe(row.customer_name, 80) || "عميل غير محدد";
      const amount = money(row.amount_minor) || "مبلغ غير متوفر";
      const method = safe(row.payment_method, 40);
      return `${index + 1}. ${customer} — ${amount}${method ? ` — ${method}` : ""}`;
    });
    let answer = `الدفعات التي ظهرت في القراءة الحالية (${value.length}):\n${lines.join("\n")}`;
    if (value.length >= 20) answer += "\n\nهذه القراءة تعرض بحد أقصى 20 دفعة، ولا تؤكد وجود دفعات أخرى أو عدم وجودها.";
    return answer;
  }

  if (route.route === "business_hours") {
    const data = record(value) || {};
    const config = record(data.config);
    if (data.exists !== true || !config) return "لم أتمكن من الحصول على إعدادات ساعات العمل الحالية.";
    const state = config.isActive === true ? "مفعّلة" : config.isActive === false ? "معطّلة" : "غير محددة";
    const today = [safe(config.todayOpenTime, 8), safe(config.todayCloseTime, 8)].filter(Boolean).join(" – ");
    const tomorrow = [safe(config.tomorrowOpenTime, 8), safe(config.tomorrowCloseTime, 8)].filter(Boolean).join(" – ");
    return [
      `إعداد ساعات العمل: ${state}`,
      safe(config.todayDate, 20) ? `اليوم (${safe(config.todayDate, 20)}): ${today || "لم تُحدد الساعات"}` : null,
      tomorrow ? `غداً: ${tomorrow}` : null,
      safe(config.tomorrowDescription, 160) ? `ملاحظة الغد: ${safe(config.tomorrowDescription, 160)}` : null,
    ].filter(Boolean).join("\n");
  }

  if (route.route === "jawwal_pay_recipient") {
    const data = record(value) || {};
    const phone = safe(data.recipient_phone, 32);
    return phone ? `رقم مستلم جوال باي المسجل حالياً: ${phone}` : "لم أجد رقم مستلم جوال باي في نتيجة قاعدة البيانات.";
  }

  if (route.route === "financial_summary") {
    const data = record(value) || {};
    const records = count(data.totalLedgerRecords);
    const balance = signedMoney(data.netBalanceMinor);
    if (typeof data.totalLedgerRecords !== "number" || balance === null) {
      return "تعذر الحصول على ملخص مالي مكتمل وموثوق من قاعدة البيانات.";
    }
    const generatedAt = safe(data.generatedAt, 40);
    return [
      "ملخص الدفتر المالي الإجمالي من قاعدة البيانات:",
      `عدد قيود الدفتر المالي: ${records}`,
      `صافي رصيد الدفتر: ${balance}`,
      generatedAt ? `وقت إنشاء الملخص: ${generatedAt}` : null,
      "هذا إجمالي قيود الدفتر، وليس كشف أرصدة العملاء الفردية.",
    ].filter(Boolean).join("\n");
  }

  return "لم أتمكن من تنسيق نتيجة القراءة بشكل موثوق.";
}
