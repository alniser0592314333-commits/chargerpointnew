import React, { useEffect, useState } from "react";
import { AlertCircle, CheckCircle2, KeyRound, LoaderCircle, MessageCircle, Save, ShieldCheck } from "lucide-react";
import { whatsappSettingsService, type WhatsAppRecoverySettingsStatus } from "../../services/whatsapp/whatsappSettingsService";

type Props = { locale: "ar" | "en" };
type Fields = {
  accessToken: string;
  phoneNumberId: string;
  graphApiVersion: string;
  templateName: string;
  templateLanguage: string;
  webhookVerifyToken: string;
  appSecret: string;
};

const initialFields: Fields = {
  accessToken: "", phoneNumberId: "", graphApiVersion: "v27.0",
  templateName: "", templateLanguage: "ar", webhookVerifyToken: "", appSecret: "",
};

export const WhatsAppAPISettingsSection: React.FC<Props> = ({ locale }) => {
  const ar = locale === "ar";
  const [fields, setFields] = useState<Fields>(initialFields);
  const [status, setStatus] = useState<WhatsAppRecoverySettingsStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [webhookTokenSaving, setWebhookTokenSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const refresh = async () => {
    setLoading(true);
    setError("");
    try {
      const next = await whatsappSettingsService.read();
      setStatus(next);
      setFields((old) => ({
        ...old,
        phoneNumberId: next.phoneNumberId || old.phoneNumberId,
        graphApiVersion: next.graphApiVersion || old.graphApiVersion,
        templateName: next.templateName || old.templateName,
        templateLanguage: next.templateLanguage || old.templateLanguage,
      }));
    } catch (cause) {
      setError(errorText(cause instanceof Error ? cause.message : ""));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void refresh(); }, []);

  const errorText = (code: string) => {
    const messages: Record<string, [string, string]> = {
      AUTH_SESSION_REQUIRED: ["الجلسة غير صالحة. سجّل الدخول من جديد.", "Your session is unavailable. Sign in again."],
      WHATSAPP_SETTINGS_PERMISSION_REQUIRED: ["تحتاج صلاحية إدارة الإعدادات لحفظ مفاتيح واتساب.", "You need settings-management permission to save WhatsApp credentials."],
      INVALID_WHATSAPP_CONFIGURATION: ["راجع القيم. تأكد من رقم Phone Number ID، واسم القالب، واللغة، وطول المفاتيح.", "Check the Phone Number ID, template name, language and credential lengths."],
      WHATSAPP_CONFIGURATION_SAVE_FAILED: ["تعذر حفظ إعدادات واتساب في المخزن الآمن.", "Could not save WhatsApp settings to the secure vault."],
      WHATSAPP_CONFIGURATION_UNAVAILABLE: ["تعذر قراءة حالة إعدادات واتساب.", "Could not read WhatsApp configuration status."],
      WHATSAPP_SETTINGS_NETWORK_ERROR: ["تعذر الاتصال بخادم الإعدادات.", "Could not reach the settings server."],
      SUPABASE_NOT_CONFIGURED: ["إعدادات الاتصال بالخادم غير مكتملة.", "Supabase connection settings are incomplete."],
    };
    return messages[code]?.[ar ? 0 : 1] || (ar ? "حدث خطأ أثناء تنفيذ العملية." : "The operation could not be completed.");
  };

  const update = (key: keyof Fields, value: string) => setFields((old) => ({ ...old, [key]: value }));

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setError("");
    setNotice("");
    setSaving(true);
    try {
      await whatsappSettingsService.save({
        ...fields,
        accessToken: fields.accessToken || undefined,
        webhookVerifyToken: fields.webhookVerifyToken || undefined,
        appSecret: fields.appSecret || undefined,
      });
      setFields((old) => ({ ...old, accessToken: "", webhookVerifyToken: "", appSecret: "" }));
      await refresh();
      setNotice(ar ? "تم حفظ إعدادات واتساب في المخزن الآمن بنجاح." : "WhatsApp settings were saved securely.");
    } catch (cause) {
      setError(errorText(cause instanceof Error ? cause.message : ""));
    } finally {
      setSaving(false);
    }
  };

  const saveWebhookToken = async (event: React.FormEvent) => {
    event.preventDefault();
    setError("");
    setNotice("");
    setWebhookTokenSaving(true);
    try {
      await whatsappSettingsService.saveWebhookToken(fields.webhookVerifyToken);
      setFields((old) => ({ ...old, webhookVerifyToken: "" }));
      await refresh();
      setNotice(ar ? "تم حفظ رمز تحقق Webhook بشكل آمن. ارجع إلى Meta واضغط تحقق وحفظ." : "Webhook verification token saved securely. Return to Meta and click Verify and Save.");
    } catch (cause) {
      setError(errorText(cause instanceof Error ? cause.message : ""));
    } finally {
      setWebhookTokenSaving(false);
    }
  };

  const field = (
    key: keyof Fields, label: string, placeholder: string, secret = false, required = false,
  ) => (
    <label className="block space-y-1.5" key={key}>
      <span className="text-xs font-semibold text-gray-700 dark:text-[#daf1de]">{label}{required ? " *" : ""}</span>
      <input
        type={secret ? "password" : "text"}
        value={fields[key]}
        onChange={(event) => update(key, event.target.value)}
        placeholder={secret && status?.configured ? (ar ? "محفوظ مسبقاً — اتركه فارغاً للاحتفاظ به" : "Already saved — leave blank to keep current value") : placeholder}
        autoComplete="off"
        spellCheck={false}
        dir="ltr"
        required={required && !(secret && status?.configured)}
        className="w-full rounded-xl border border-gray-200 dark:border-[#17443c] bg-white dark:bg-[#071f1b] px-3 py-2.5 text-sm text-gray-900 dark:text-[#daf1de] outline-none focus:ring-2 focus:ring-emerald-600/30"
      />
    </label>
  );

  return (
    <div className="space-y-5" dir={ar ? "rtl" : "ltr"}>
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-xl bg-emerald-50 dark:bg-[#0c312b] text-emerald-700 dark:text-[#8eb698] flex items-center justify-center shrink-0">
          <MessageCircle className="w-5 h-5" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-bold text-gray-900 dark:text-[#daf1de]">{ar ? "إعدادات WhatsApp Business API" : "WhatsApp Business API settings"}</h3>
          <p className="mt-1 text-xs leading-5 text-gray-500 dark:text-[#8eb698]">
            {ar ? "أدخل بيانات Meta مرة واحدة. ستُستخدم لإرسال رمز استعادة الحساب تلقائياً إلى الرقمين +970 و+972." : "Enter your Meta credentials once. They power automatic account-recovery OTP delivery to both +970 and +972 destinations."}
          </p>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-sm text-gray-500"><LoaderCircle className="w-4 h-4 animate-spin" />{ar ? "جارٍ قراءة الحالة..." : "Loading status..."}</div>
      ) : (
        <div className={`rounded-xl border px-3 py-3 flex items-center gap-2 ${status?.configured ? "border-emerald-200 bg-emerald-50/70 dark:border-emerald-900/60 dark:bg-emerald-950/20" : "border-amber-200 bg-amber-50/70 dark:border-amber-900/60 dark:bg-amber-950/20"}`}>
          {status?.configured ? <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" /> : <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />}
          <span className="text-xs font-semibold text-gray-800 dark:text-[#daf1de]">
            {status?.configured ? (ar ? "بيانات واتساب محفوظة في المخزن الآمن" : "WhatsApp credentials are saved in the secure vault") : (ar ? "لم يتم إعداد واتساب بعد" : "WhatsApp is not configured yet")}
          </span>
        </div>
      )}

      <form onSubmit={saveWebhookToken} className="rounded-xl border border-emerald-200 dark:border-[#17443c] p-3 space-y-3">
        <div className="text-sm font-bold text-gray-800 dark:text-[#daf1de]">{ar ? "الخطوة الأولى: رمز تحقق Webhook" : "Step 1: Webhook verification token"}</div>
        <p className="text-xs leading-5 text-gray-500 dark:text-[#8eb698]">{ar ? "احفظ هذا الرمز وحده أولاً. استخدم نفس النص حرفياً في Meta. لا تحتاج إلى Access Token أو App Secret في هذه الخطوة." : "Save this token by itself first. Enter the exact same text in Meta. No Access Token or App Secret is needed for this step."}</p>
        {field("webhookVerifyToken", "WHATSAPP_WEBHOOK_VERIFY_TOKEN", ar ? "أنشئ رمزاً عشوائياً من 8 أحرف على الأقل" : "Create a random token of at least 8 characters", true, !status?.hasWebhookVerifyToken)}
        {status?.hasWebhookVerifyToken && <p className="text-[11px] text-emerald-700 dark:text-emerald-300">{ar ? "يوجد رمز تحقق محفوظ. اترك الحقل فارغاً للاحتفاظ به." : "A verification token is already saved. Leave blank to keep it."}</p>}
        <button type="submit" disabled={webhookTokenSaving || loading || !fields.webhookVerifyToken.trim()} className="w-full rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white font-semibold text-sm py-3 flex items-center justify-center gap-2">
          {webhookTokenSaving ? <LoaderCircle className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
          {webhookTokenSaving ? (ar ? "جارٍ حفظ رمز التحقق..." : "Saving token...") : (ar ? "حفظ رمز Webhook وحده" : "Save webhook token only")}
        </button>
      </form>

      <form onSubmit={save} className="space-y-4">
        <div className="rounded-xl border border-gray-200 dark:border-[#17443c] p-3 space-y-3">
          <div className="flex items-center gap-2 text-sm font-bold text-gray-800 dark:text-[#daf1de]"><KeyRound className="w-4 h-4" />{ar ? "بقية مفاتيح الاتصال (بعد نجاح تحقق Meta)" : "Remaining credentials (after Meta verification)"}</div>
          {field("accessToken", "WHATSAPP_ACCESS_TOKEN", ar ? "الصق Access Token من Meta" : "Paste Meta access token", true, true)}
          {field("appSecret", "WHATSAPP_APP_SECRET", ar ? "App Secret من إعدادات تطبيق Meta" : "Meta App Secret", true, true)}
          <p className="text-[11px] leading-5 text-gray-500 dark:text-[#8eb698] flex items-start gap-1.5"><ShieldCheck className="w-3.5 h-3.5 mt-0.5 shrink-0" />{ar ? "المفاتيح لا تُعرض مرة أخرى بعد الحفظ، ولا تُخزّن في التطبيق أو في جدول مكشوف. اترك الحقل فارغاً عند التعديل للاحتفاظ بالمفتاح السابق. رمز Webhook يُحفظ في الخطوة المنفصلة أعلاه." : "Secrets are never shown again after saving and are not stored in browser-accessible tables. Leave a secret field blank to keep its current value. The webhook token is saved separately above."}</p>
        </div>

        <div className="rounded-xl border border-gray-200 dark:border-[#17443c] p-3 space-y-3">
          <div className="text-sm font-bold text-gray-800 dark:text-[#daf1de]">{ar ? "بيانات رقم واتساب والقالب" : "WhatsApp sender and template"}</div>
          <label className="block space-y-1.5">
            <span className="text-xs font-semibold text-gray-700 dark:text-[#daf1de]">{ar ? "رابط Webhook الذي تضيفه في Meta" : "Webhook callback URL for Meta"}</span>
            <input readOnly value="https://ydhcyamtgioyrxfarkwk.supabase.co/functions/v1/whatsapp-account-recovery-webhook" dir="ltr" className="w-full rounded-xl border border-gray-200 dark:border-[#17443c] bg-gray-50 dark:bg-[#071f1b] px-3 py-2.5 text-[11px] text-gray-700 dark:text-[#8eb698] select-all" />
          </label>
          {field("phoneNumberId", "WHATSAPP_PHONE_NUMBER_ID", "123456789012345", false, true)}
          {field("graphApiVersion", "WHATSAPP_GRAPH_API_VERSION", "v27.0", false, true)}
          {field("templateName", "WHATSAPP_OTP_TEMPLATE_NAME", "chargerpoint_account_recovery", false, true)}
          {field("templateLanguage", "WHATSAPP_OTP_TEMPLATE_LANGUAGE", "ar", false, true)}
          <p className="text-[11px] leading-5 text-gray-500 dark:text-[#8eb698]">{ar ? "يجب أن يكون القالب معتمداً من Meta من نوع AUTHENTICATION وبزر COPY_CODE ومدة انتهاء 15 دقيقة، وأن يكون رقم الإرسال مرتبطاً بنفس WhatsApp Business Account." : "Meta must approve this AUTHENTICATION template with a COPY_CODE button and 15-minute expiry; the sender must belong to the configured WhatsApp Business Account."}</p>
        </div>

        {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 dark:bg-red-950/20 dark:border-red-900/60 p-3 text-xs text-red-700 dark:text-red-300">{error}</div>}
        {notice && <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 dark:bg-emerald-950/20 dark:border-emerald-900/60 p-3 text-xs text-emerald-700 dark:text-emerald-300">{notice}</div>}

        <button type="submit" disabled={saving || loading} className="w-full rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white font-semibold text-sm py-3 flex items-center justify-center gap-2">
          {saving ? <LoaderCircle className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          {saving ? (ar ? "جارٍ الحفظ..." : "Saving...") : (ar ? "حفظ إعدادات WhatsApp API" : "Save WhatsApp API settings")}
        </button>
      </form>
    </div>
  );
};
