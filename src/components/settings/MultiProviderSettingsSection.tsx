import React, { useEffect, useState } from "react";
import { AlertCircle, CheckCircle2, KeyRound, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import {
  aiSettingsService,
  type SarahAIManagedProviderConfig,
  type SarahAIProviderId,
  type SarahAIServiceType,
  type SarahAIPrimaryProviders,
} from "../../services/ai/aiSettingsService";

type CardDefinition = {
  providerId: SarahAIProviderId;
  serviceType: SarahAIServiceType;
  title: string;
  serviceLabel: string;
  defaultModel: string;
  defaultPriority: number;
  note: string;
  needsAccountId?: boolean;
  needsVoiceId?: boolean;
  needsVoice?: boolean;
};

const cards: CardDefinition[] = [
  { providerId: "groq", serviceType: "llm", title: "Groq", serviceLabel: "LLM · ذكاء نصي", defaultModel: "llama-3.3-70b-versatile", defaultPriority: 10, note: "بديل للنصوص وتشغيل الأدوات؛ تُنفذ أدوات سارة بنفس صلاحيات وقواعد قاعدة البيانات." },
  { providerId: "groq", serviceType: "stt", title: "Groq", serviceLabel: "STT · تحويل الصوت إلى نص", defaultModel: "whisper-large-v3-turbo", defaultPriority: 10, note: "Whisper متعدد اللغات؛ سيُستخدم للصوت بعد تفعيل مسار STT." },
  { providerId: "deepgram", serviceType: "stt", title: "Deepgram", serviceLabel: "STT · تحويل الصوت إلى نص", defaultModel: "nova-3", defaultPriority: 20, note: "يحتاج API Key. اختبار الاتصال يتحقق من صلاحية الحساب." },
  { providerId: "deepgram", serviceType: "tts", title: "Deepgram", serviceLabel: "TTS · تحويل النص إلى صوت", defaultModel: "aura-2-thalia-en", defaultPriority: 30, note: "تم ربط مسار الصوت؛ اختبر جودة العربية واللهجة قبل اعتماده الأساسي." },
  { providerId: "elevenlabs", serviceType: "tts", title: "ElevenLabs", serviceLabel: "TTS · تحويل النص إلى صوت", defaultModel: "eleven_multilingual_v2", defaultPriority: 10, needsVoiceId: true, note: "أدخل Voice ID ثم اختبر نطق العربية واللهجة الفلسطينية قبل اعتماده الأساسي." },
  { providerId: "elevenlabs", serviceType: "stt", title: "ElevenLabs", serviceLabel: "STT · تحويل الصوت إلى نص", defaultModel: "scribe_v2", defaultPriority: 40, note: "خيار إضافي للتفريغ الصوتي." },
  { providerId: "openai", serviceType: "llm", title: "OpenAI", serviceLabel: "LLM · ذكاء نصي", defaultModel: "gpt-5.4-mini", defaultPriority: 50, note: "بديل اختياري للنصوص وتشغيل الأدوات؛ يتطلب موافقتك على أي تكلفة لدى المزود." },
  { providerId: "openai", serviceType: "stt", title: "OpenAI", serviceLabel: "STT · تحويل الصوت إلى نص", defaultModel: "gpt-transcribe", defaultPriority: 50, note: "مزود اختياري لتحويل التسجيلات إلى نص." },
  { providerId: "openai", serviceType: "tts", title: "OpenAI", serviceLabel: "TTS · تحويل النص إلى صوت", defaultModel: "gpt-4o-mini-tts", defaultPriority: 50, needsVoice: true, note: "مزود اختياري للصوت؛ قد يترتب عليه استخدام مدفوع بعد موافقتك." },
  { providerId: "cloudflare", serviceType: "stt", title: "Cloudflare Workers AI", serviceLabel: "STT · تحويل الصوت إلى نص", defaultModel: "@cf/openai/whisper-large-v3-turbo", defaultPriority: 30, note: "يتطلب API Token وAccount ID من Cloudflare.", needsAccountId: true },
];

type Draft = { modelId: string; apiKey: string; accountId: string; priority: string; voiceId: string; voice: string };
const keyOf = (providerId: string, serviceType: string) => providerId + ":" + serviceType;

export const MultiProviderSettingsSection: React.FC<{ locale: "ar" | "en" }> = ({ locale }) => {
  const ar = locale === "ar";
  const [saved, setSaved] = useState<SarahAIManagedProviderConfig[]>([]);
  const [primary, setPrimary] = useState<SarahAIPrimaryProviders>({});
  const [legacyConfig, setLegacyConfig] = useState<{ providerId?: SarahAIProviderId; enabled?: boolean } | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const refresh = async () => {
    const [rows, preferences, legacy] = await Promise.all([
      aiSettingsService.listProviders(),
      aiSettingsService.listPrimaryProviders(),
      aiSettingsService.read(),
    ]);
    setSaved(rows);
    setPrimary(preferences);
    setLegacyConfig(legacy ? { providerId: legacy.providerId, enabled: legacy.enabled } : null);
    setDrafts((current) => {
      const next = { ...current };
      for (const card of cards) {
        const key = keyOf(card.providerId, card.serviceType);
        const existing = rows.find((row) => row.providerId === card.providerId && row.serviceType === card.serviceType);
        if (!next[key]) next[key] = {
          modelId: existing?.modelId || card.defaultModel,
          apiKey: "",
          priority: String(existing?.priority || card.defaultPriority),
          accountId: typeof existing?.extraConfig.accountId === "string" ? existing.extraConfig.accountId : "",
          voiceId: typeof existing?.extraConfig.voiceId === "string" ? existing.extraConfig.voiceId : "",
          voice: typeof existing?.extraConfig.voice === "string" ? existing.extraConfig.voice : "alloy",
        };
        else if (existing) next[key] = { ...next[key], modelId: existing.modelId,
          priority: String(existing.priority || card.defaultPriority),
          accountId: typeof existing.extraConfig.accountId === "string" ? existing.extraConfig.accountId : next[key].accountId,
          voiceId: typeof existing.extraConfig.voiceId === "string" ? existing.extraConfig.voiceId : next[key].voiceId,
          voice: typeof existing.extraConfig.voice === "string" ? existing.extraConfig.voice : next[key].voice };
      }
      return next;
    });
  };

  useEffect(() => { void refresh().catch(() => setError(ar ? "تعذر تحميل قائمة المزوّدين." : "Could not load provider settings.")); }, []);

  const primaryOptions = (serviceType: SarahAIServiceType) => {
    const available = saved.filter((row) => row.serviceType === serviceType
      && row.enabled && row.lastTestStatus === "connected" && row.hasApiKey);
    const options: Array<{ providerId: SarahAIProviderId; label: string }> = available.map((row) => ({ providerId: row.providerId, label: row.providerId }));
    if (serviceType === "llm" && legacyConfig?.providerId === "gemini" && legacyConfig.enabled) {
      options.unshift({ providerId: "gemini", label: "Gemini" });
    }
    return options;
  };

  const selectPrimaryProvider = async (serviceType: SarahAIServiceType, providerId: SarahAIProviderId) => {
    setBusy("primary:" + serviceType); setError(""); setNotice("");
    try {
      await aiSettingsService.setPrimaryProvider(serviceType, providerId);
      await refresh();
      setNotice(ar ? "تم تغيير المزود الأساسي. سيُستخدم مباشرة في الطلبات الجديدة." : "Primary provider changed. New requests will use it immediately.");
    } catch (e) { setError(errorText(e, ar)); }
    finally { setBusy(null); }
  };

  const updateDraft = (key: string, field: keyof Draft, value: string) =>
    setDrafts((current) => ({ ...current, [key]: { ...(current[key] || { modelId: "", apiKey: "", accountId: "", priority: "100", voiceId: "", voice: "alloy" }), [field]: value } }));

  const save = async (card: CardDefinition) => {
    const key = keyOf(card.providerId, card.serviceType);
    const draft = drafts[key];
    if (!draft?.modelId.trim()) { setError(ar ? "أدخل اسم الموديل." : "Enter a model ID."); return; }
    if (!Number.isInteger(Number(draft.priority)) || Number(draft.priority) < 1 || Number(draft.priority) > 1000) { setError(ar ? "الأولوية يجب أن تكون رقماً صحيحاً بين 1 و1000." : "Priority must be an integer between 1 and 1000."); return; }
    if (!saved.some((row) => row.providerId === card.providerId && row.serviceType === card.serviceType && row.hasApiKey) && !draft.apiKey.trim()) {
      setError(ar ? "أدخل مفتاح API أولاً." : "Enter an API key first."); return;
    }
    setBusy(key); setError(""); setNotice("");
    try {
      await aiSettingsService.saveProvider({
        providerId: card.providerId, serviceType: card.serviceType, modelId: draft.modelId,
        priority: Number(draft.priority),
        apiKey: draft.apiKey.trim() || undefined,
        extraConfig: {
          ...(card.needsAccountId ? { accountId: draft.accountId.trim() } : {}),
          ...(card.needsVoiceId ? { voiceId: draft.voiceId.trim() } : {}),
          ...(card.needsVoice ? { voice: draft.voice.trim() || "alloy" } : {}),
        },
        generationConfig: { timeoutMs: 15000 },
      });
      updateDraft(key, "apiKey", "");
      await refresh();
      setNotice(ar ? "تم حفظ بيانات المزوّد بأمان. اختبر الاتصال قبل تفعيله." : "Provider credentials saved securely. Test the connection before enabling it.");
    } catch (e) { setError(errorText(e, ar)); }
    finally { setBusy(null); }
  };

  const test = async (card: CardDefinition) => {
    const key = keyOf(card.providerId, card.serviceType);
    setBusy(key); setError(""); setNotice("");
    try {
      const result = await aiSettingsService.testProvider(card.providerId, card.serviceType);
      if (!result.connected) throw new Error(result.error || "PROVIDER_CONNECTION_FAILED");
      await refresh();
      setNotice(ar ? "اختبار الاتصال ناجح. يمكنك تفعيل المزوّد؛ واختبر عينة الصوت للتأكد من جودة العربية." : "Connection test succeeded. You may enable this provider; listen to an audio sample to verify Arabic quality.");
    } catch (e) { setError(errorText(e, ar)); }
    finally { setBusy(null); }
  };

  const toggle = async (card: CardDefinition, enabled: boolean) => {
    const key = keyOf(card.providerId, card.serviceType);
    if (enabled && card.providerId === "openai" && !window.confirm(ar
      ? "OpenAI API مدفوع حسب الاستخدام. هل توافق على تفعيل هذا المسار عند تعطل المزود الأساسي؟"
      : "OpenAI API is usage-billed. Do you approve enabling it as a fallback when the primary provider is unavailable?")) return;
    setBusy(key); setError(""); setNotice("");
    try { await aiSettingsService.setProviderEnabled(card.providerId, card.serviceType, enabled, enabled && card.providerId === "openai"); await refresh(); }
    catch (e) { setError(errorText(e, ar)); }
    finally { setBusy(null); }
  };

  const remove = async (card: CardDefinition) => {
    const key = keyOf(card.providerId, card.serviceType);
    if (!window.confirm(ar ? "حذف مفتاح وإعداد هذا المزوّد؟" : "Delete this provider key and configuration?")) return;
    setBusy(key); setError(""); setNotice("");
    try { await aiSettingsService.deleteProvider(card.providerId, card.serviceType); await refresh(); setNotice(ar ? "تم حذف إعداد المزوّد." : "Provider configuration deleted."); }
    catch (e) { setError(errorText(e, ar)); }
    finally { setBusy(null); }
  };

  return <section className="space-y-4" dir={ar ? "rtl" : "ltr"}>
    <div className="flex items-start gap-3">
      <div className="w-10 h-10 rounded-xl bg-sky-50 dark:bg-[#0c312b] flex items-center justify-center text-sky-700 dark:text-[#8eb698]"><ShieldCheck className="w-5 h-5" /></div>
      <div><h3 className="text-base font-bold text-gray-900 dark:text-[#daf1de]">{ar ? "مركز مزوّدي الذكاء الاصطناعي" : "AI Provider Center"}</h3>
        <p className="text-xs leading-6 text-gray-500 dark:text-[#8eb698]">{ar ? "أدخل مفاتيح الخدمات مرة واحدة، اختبرها، ثم فعّل المسارات التي تريد استخدامها. المفاتيح تحفظ في الخادم ولا تعود للواجهة." : "Add service credentials once, test them, then enable the routes you want to use. Secrets remain server-side."}</p></div>
    </div>
    {error && <div className="rounded-lg bg-red-50 dark:bg-red-950/30 p-3 text-sm text-red-700 dark:text-red-300 flex gap-2"><AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />{error}</div>}
    {notice && <div className="rounded-lg bg-emerald-50 dark:bg-emerald-950/20 p-3 text-sm text-emerald-800 dark:text-emerald-200 flex gap-2"><CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />{notice}</div>}
    <div className="rounded-xl border border-sky-200 dark:border-[#17443c] p-4 space-y-3">
      <div>
        <h4 className="text-sm font-bold text-gray-900 dark:text-[#daf1de]">{ar ? "اختيار المزود الأساسي" : "Choose primary providers"}</h4>
        <p className="text-xs leading-5 text-gray-500 dark:text-[#8eb698]">{ar ? "اختر المزود الذي تبدأ به سارة مباشرة. البدائل المفعّلة والمختبرة تبقى جاهزة للتحويل عند الحاجة. لا يظهر هنا إلا المزود الذي اجتاز الاختبار." : "Choose which provider Sarah starts with. Other enabled and tested providers remain available for failover."}</p>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {([
          ["llm", ar ? "الذكاء النصي وتشغيل المهام" : "Text AI and task execution"],
          ["stt", ar ? "تحويل الصوت إلى نص" : "Speech to text"],
          ["tts", ar ? "تحويل النص إلى صوت" : "Text to speech"],
        ] as Array<[SarahAIServiceType, string]>).map(([serviceType, label]) => {
          const options = primaryOptions(serviceType);
          const selected = primary[serviceType] || (serviceType === "llm" && legacyConfig?.providerId === "gemini" && legacyConfig.enabled ? "gemini" : "");
          return <div key={serviceType}>
            <label className="block text-xs text-gray-600 dark:text-[#8eb698] mb-1">{label}</label>
            <select value={selected} disabled={busy === "primary:" + serviceType || options.length === 0}
              onChange={(e) => { if (e.target.value) void selectPrimaryProvider(serviceType, e.target.value as SarahAIProviderId); }}
              className="w-full rounded-lg border border-gray-200 dark:border-[#17443c] bg-white dark:bg-[#071f1b] px-3 py-2 text-sm text-gray-900 dark:text-[#daf1de] disabled:opacity-50">
              <option value="">{ar ? "لم يتم إعداد مزود مختبر بعد" : "No tested provider configured"}</option>
              {options.map((option) => <option key={option.providerId} value={option.providerId}>{option.label}</option>)}
            </select>
            {busy === "primary:" + serviceType && <span className="text-[11px] text-gray-500">{ar ? "جارٍ الحفظ..." : "Saving..."}</span>}
          </div>;
        })}
      </div>
      <p className="text-[11px] leading-5 text-gray-500 dark:text-[#8eb698]">{ar ? "تغيير مزود تحويل الصوت إلى نص يؤثر على التسجيلات المرسلة بعد التغيير. الصوت المباشر (Live) يبقى على Gemini حالياً ولا يتبدل بهذا الخيار." : "STT selection applies to new recorded voice messages. Live voice sessions remain on Gemini and are not changed by this selector."}</p>
    </div>
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
      {cards.map((card) => {
        const key = keyOf(card.providerId, card.serviceType);
        const draft = drafts[key] || { modelId: card.defaultModel, apiKey: "", accountId: "", priority: String(card.defaultPriority), voiceId: "", voice: "alloy" };
        const row = saved.find((item) => item.providerId === card.providerId && item.serviceType === card.serviceType);
        const working = busy === key;
        return <div key={key} className="rounded-xl border border-gray-200 dark:border-[#17443c] p-4 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div><div className="text-sm font-bold text-gray-900 dark:text-[#daf1de]">{card.title}</div><div className="text-xs text-gray-500 dark:text-[#8eb698]">{card.serviceLabel}</div></div>
            <span className="text-[11px] rounded-full px-2 py-1 bg-gray-100 dark:bg-[#0c312b] text-gray-600 dark:text-[#8eb698]">{row?.enabled ? (ar ? "مفعّل" : "Enabled") : row?.lastTestStatus === "connected" ? (ar ? "تم الاختبار" : "Tested") : row?.hasApiKey ? (ar ? "محفوظ" : "Saved") : (ar ? "غير مُعدّ" : "Not set")}</span>
          </div>
          <div><label className="block text-xs text-gray-600 dark:text-[#8eb698] mb-1">{ar ? "اسم الموديل" : "Model ID"}</label>
            <input value={draft.modelId} onChange={(e) => updateDraft(key, "modelId", e.target.value)} dir="ltr" autoComplete="off" className="w-full rounded-lg border border-gray-200 dark:border-[#17443c] bg-white dark:bg-[#071f1b] px-3 py-2 text-sm text-gray-900 dark:text-[#daf1de]" /></div>
          <div><label className="block text-xs text-gray-600 dark:text-[#8eb698] mb-1">{ar ? "أولوية المزوّد (رقم أقل = أولوية أعلى)" : "Provider priority (lower number = higher priority)"}</label>
            <input type="number" min="1" max="1000" step="1" value={draft.priority} onChange={(e) => updateDraft(key, "priority", e.target.value)} dir="ltr" className="w-full rounded-lg border border-gray-200 dark:border-[#17443c] bg-white dark:bg-[#071f1b] px-3 py-2 text-sm text-gray-900 dark:text-[#daf1de]" /></div>
          {card.needsAccountId && <div><label className="block text-xs text-gray-600 dark:text-[#8eb698] mb-1">Cloudflare Account ID</label>
            <input value={draft.accountId} onChange={(e) => updateDraft(key, "accountId", e.target.value)} dir="ltr" autoComplete="off" className="w-full rounded-lg border border-gray-200 dark:border-[#17443c] bg-white dark:bg-[#071f1b] px-3 py-2 text-sm text-gray-900 dark:text-[#daf1de]" /></div>}
          {card.needsVoiceId && <div><label className="block text-xs text-gray-600 dark:text-[#8eb698] mb-1">ElevenLabs Voice ID</label>
            <input value={draft.voiceId} onChange={(e) => updateDraft(key, "voiceId", e.target.value)} dir="ltr" autoComplete="off" className="w-full rounded-lg border border-gray-200 dark:border-[#17443c] bg-white dark:bg-[#071f1b] px-3 py-2 text-sm text-gray-900 dark:text-[#daf1de]" /></div>}
          {card.needsVoice && <div><label className="block text-xs text-gray-600 dark:text-[#8eb698] mb-1">OpenAI Voice</label>
            <input value={draft.voice} onChange={(e) => updateDraft(key, "voice", e.target.value)} dir="ltr" autoComplete="off" className="w-full rounded-lg border border-gray-200 dark:border-[#17443c] bg-white dark:bg-[#071f1b] px-3 py-2 text-sm text-gray-900 dark:text-[#daf1de]" /></div>}
          <div><label className="block text-xs text-gray-600 dark:text-[#8eb698] mb-1 flex items-center gap-1"><KeyRound className="w-3 h-3" />API Key / Token</label>
            <input type="password" value={draft.apiKey} onChange={(e) => updateDraft(key, "apiKey", e.target.value)} placeholder={row?.hasApiKey ? (ar ? "محفوظ — اتركه فارغاً أو أدخل مفتاحاً جديداً" : "Saved — leave blank or enter a replacement") : (ar ? "أدخل المفتاح" : "Enter API key")} autoComplete="new-password" dir="ltr" className="w-full rounded-lg border border-gray-200 dark:border-[#17443c] bg-white dark:bg-[#071f1b] px-3 py-2 text-sm text-gray-900 dark:text-[#daf1de]" /></div>
          <p className="text-[11px] leading-5 text-gray-500 dark:text-[#8eb698]">{card.note}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={working} onClick={() => void save(card)} className="rounded-lg bg-emerald-700 text-white px-3 py-2 text-xs disabled:opacity-50">{ar ? "حفظ المفتاح" : "Save key"}</button>
            <button type="button" disabled={working || !row?.hasApiKey} onClick={() => void test(card)} className="rounded-lg border border-gray-300 dark:border-[#17443c] px-3 py-2 text-xs text-gray-700 dark:text-[#daf1de] disabled:opacity-40"><RefreshCw className="w-3 h-3 inline me-1" />{ar ? "اختبار" : "Test"}</button>
            <button type="button" disabled={working || !row?.hasApiKey || (row?.enabled ? false : row?.lastTestStatus !== "connected")} onClick={() => void toggle(card, !row?.enabled)} className="rounded-lg border border-gray-300 dark:border-[#17443c] px-3 py-2 text-xs text-gray-700 dark:text-[#daf1de] disabled:opacity-40">{row?.enabled ? (ar ? "إيقاف" : "Disable") : (ar ? "تفعيل" : "Enable")}</button>
            {row?.hasApiKey && <button type="button" disabled={working} onClick={() => void remove(card)} className="rounded-lg border border-red-200 px-3 py-2 text-xs text-red-600 disabled:opacity-40"><Trash2 className="w-3 h-3 inline me-1" />{ar ? "حذف" : "Delete"}</button>}
          </div>
          {working && <div className="text-xs text-gray-500">{ar ? "جارٍ التنفيذ..." : "Working..."}</div>}
        </div>;
      })}
    </div>
    <p className="text-[11px] leading-5 text-gray-500 dark:text-[#8eb698]">{ar ? "المسارات المفعّلة بعد نجاح الاختبار تدخل سلسلة التحويل عند تعطل المزود الأساسي، مع بقاء صلاحيات سارة وفحوصات قاعدة البيانات كما هي. جلسات الصوت المباشر تبقى على Gemini حالياً؛ البدائل تغطي التفريغ الصوتي المسجّل وتوليد الرد الصوتي." : "Enabled, tested routes join failover when the primary provider is unavailable; Sarah's permissions and database checks remain unchanged. Live voice sessions still use Gemini; alternatives cover recorded transcription and generated speech."}</p>
  </section>;
};

function errorText(error: unknown, ar: boolean) {
  const code = error instanceof Error ? error.message : "";
  const labels: Record<string, [string, string]> = {
    AI_MANAGE_PERMISSION_REQUIRED: ["لا تملك صلاحية إدارة إعدادات الذكاء الاصطناعي.", "AI settings management permission is required."],
    PROVIDER_NOT_CONFIGURED: ["احفظ مفتاح API أولاً.", "Save an API key first."],
    PROVIDER_MUST_PASS_TEST_BEFORE_ENABLE: ["اختبر الاتصال بنجاح قبل تفعيل المزوّد.", "Pass the connection test before enabling this provider."],
    PROVIDER_CONFIGURATION_REJECTED: ["الخادم رفض الإعدادات. تحقق من القيم.", "The server rejected this configuration."],
    PROVIDER_CONNECTION_FAILED: ["فشل الاتصال بالمزوّد.", "Provider connection failed."],
    DEEPGRAM_API_KEY_REJECTED: ["مفتاح Deepgram غير صحيح أو لا يملك الصلاحية.", "Deepgram rejected this API key."],
    DEEPGRAM_QUOTA_OR_RATE_LIMIT: ["وصلت إلى حد الاستخدام في Deepgram.", "Deepgram quota or rate limit was reached."],
    ELEVENLABS_API_KEY_REJECTED: ["مفتاح ElevenLabs غير صحيح أو لا يملك الصلاحية.", "ElevenLabs rejected this API key."],
    ELEVENLABS_VOICE_ID_REQUIRED: ["أدخل Voice ID الصحيح من حساب ElevenLabs.", "Enter a valid ElevenLabs Voice ID."],
    ELEVENLABS_VOICE_NOT_FOUND: ["Voice ID غير موجود أو غير متاح لهذا المفتاح.", "The ElevenLabs Voice ID was not found or is unavailable to this key."],
    ELEVENLABS_QUOTA_OR_RATE_LIMIT: ["وصلت إلى حد الاستخدام في ElevenLabs.", "ElevenLabs quota or rate limit was reached."],
    OPENAI_API_KEY_REJECTED: ["مفتاح OpenAI غير صحيح أو لا يملك الصلاحية.", "OpenAI rejected this API key."],
    OPENAI_MODEL_NOT_FOUND: ["الموديل المحدد غير متاح لهذا المفتاح.", "The selected OpenAI model is unavailable to this API key."],
    OPENAI_QUOTA_OR_RATE_LIMIT: ["وصلت إلى حد الاستخدام في OpenAI.", "OpenAI quota or rate limit was reached."],
    GROQ_API_KEY_REJECTED: ["مفتاح Groq غير صحيح أو لا يملك الصلاحية.", "Groq rejected this API key."],
    GROQ_QUOTA_OR_RATE_LIMIT: ["وصلت إلى حد الاستخدام في Groq.", "Groq quota or rate limit was reached."],
    CLOUDFLARE_API_TOKEN_REJECTED: ["رمز Cloudflare غير صحيح أو لا يملك الصلاحية.", "Cloudflare rejected this API token."],
    CLOUDFLARE_MODEL_NOT_FOUND: ["موديل Whisper المحدد غير موجود أو لا يدعم تحويل الصوت.", "The selected Cloudflare model was not found for speech recognition."],
    CLOUDFLARE_QUOTA_OR_RATE_LIMIT: ["وصلت إلى حد الاستخدام في Cloudflare.", "Cloudflare quota or rate limit was reached."],
    INVALID_PROVIDER_CONFIGURATION: ["راجع اسم الموديل والبيانات المطلوبة.", "Check the model ID and required fields."],
  };
  const pair = labels[code];
  return pair ? pair[ar ? 0 : 1] : (ar ? "تعذر تنفيذ العملية. تحقق من الاتصال والإعدادات." : "The operation failed. Check the connection and settings.");
}
