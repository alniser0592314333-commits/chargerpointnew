import React, { useCallback, useEffect, useState } from "react";
import { Activity, AlertTriangle, CheckCircle2, CircleStop, Eye, Mic, Smartphone } from "lucide-react";
import { Button } from "../ui/Button";
import { sarahLiveControl, type SarahLiveObservation, type SarahLiveScope, type SarahLiveStatus } from "../../services/sarahLiveControl";
import { sarahLiveSettingsService, type SarahLiveProviderConfig } from "../../services/ai/sarahLiveSettingsService";

export const SarahLiveSettingsCard: React.FC<{ locale: "ar" | "en" }> = ({ locale }) => {
  const ar = locale === "ar";
  const [scope, setScope] = useState<SarahLiveScope>("APP_ONLY");
  const [status, setStatus] = useState<SarahLiveStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [accessibilityDisclosureAccepted, setAccessibilityDisclosureAccepted] = useState(false);
  const [orbPanelOpen, setOrbPanelOpen] = useState(false);
  const [observation, setObservation] = useState<SarahLiveObservation | null>(null);
  const [providerConfig, setProviderConfig] = useState<SarahLiveProviderConfig | null>(null);
  const [liveApiKey, setLiveApiKey] = useState("");
  const [providerBusy, setProviderBusy] = useState(false);
  const [providerError, setProviderError] = useState("");
  const [providerNotice, setProviderNotice] = useState("");
  const refresh = useCallback(async () => {
    try { const current = await sarahLiveControl.getStatus(); setStatus(current); setScope(current.scope); } catch { setStatus(null); }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const refreshProvider = useCallback(async () => {
    try { setProviderConfig(await sarahLiveSettingsService.read()); }
    catch (cause) { setProviderError(cause instanceof Error ? cause.message : "SARAH_LIVE_SETTINGS_FAILED"); }
  }, []);
  useEffect(() => { void refreshProvider(); }, [refreshProvider]);

  const saveLiveApi = async () => {
    if (!liveApiKey.trim() && !providerConfig?.hasApiKey) {
      setProviderError(ar ? "أدخل مفتاح Gemini Live API أولاً." : "Enter a Gemini Live API key first.");
      return;
    }
    setProviderBusy(true); setProviderError(""); setProviderNotice("");
    try {
      await sarahLiveSettingsService.save(liveApiKey.trim() || undefined);
      setLiveApiKey("");
      await refreshProvider();
      setProviderNotice(ar ? "تم حفظ مفتاح Sarah Live بشكل مشفر في الخادم. اختبر الاتصال قبل التفعيل." : "Sarah Live key saved securely on the server. Test the connection before enabling it.");
    } catch (cause) { setProviderError(cause instanceof Error ? cause.message : "SARAH_LIVE_CONFIG_SAVE_FAILED"); }
    finally { setProviderBusy(false); }
  };
  const testLiveApi = async () => {
    setProviderBusy(true); setProviderError(""); setProviderNotice("");
    try {
      await sarahLiveSettingsService.test();
      await refreshProvider();
      setProviderNotice(ar ? "اتصال Gemini Live API ناجح." : "Gemini Live API connection succeeded.");
    } catch (cause) {
      setProviderError(cause instanceof Error ? cause.message : "SARAH_LIVE_PROVIDER_UNAVAILABLE");
      await refreshProvider();
    } finally { setProviderBusy(false); }
  };
  const toggleLiveApi = async (enabled: boolean) => {
    setProviderBusy(true); setProviderError(""); setProviderNotice("");
    try {
      await sarahLiveSettingsService.setEnabled(enabled);
      await refreshProvider();
      setProviderNotice(enabled ? (ar ? "تم تفعيل مزود Sarah Live." : "Sarah Live provider enabled.") : (ar ? "تم إيقاف مزود Sarah Live." : "Sarah Live provider disabled."));
    } catch (cause) { setProviderError(cause instanceof Error ? cause.message : "SARAH_LIVE_TEST_REQUIRED"); }
    finally { setProviderBusy(false); }
  };

  useEffect(() => {
    if (!sarahLiveControl.isNative()) return;
    let disposed = false;
    let removeListener: (() => Promise<void>) | undefined;
    void sarahLiveControl.addOrbTapListener(() => {
      if (disposed) return;
      setOrbPanelOpen(true);
      void sarahLiveControl.observeScreen().then(setObservation).catch(() => setObservation(null));
    }).then((handle) => {
      if (disposed) void handle.remove();
      else removeListener = () => handle.remove();
    }).catch(() => undefined);
    return () => {
      disposed = true;
      if (removeListener) void removeListener();
    };
  }, []);

  const observeNow = async () => {
    try {
      setObservation(await sarahLiveControl.observeScreen());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : (ar ? "تعذر قراءة الشاشة." : "Could not inspect the screen."));
    }
  };

  const tapObservedLabel = async (label: string) => {
    setBusy(true);
    setError("");
    try {
      await sarahLiveControl.tapText(label);
      await new Promise((resolve) => setTimeout(resolve, 350));
      await observeNow();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : (ar ? "تعذر تنفيذ النقر." : "Could not tap the target."));
    } finally {
      setBusy(false);
    }
  };

  const enable = async () => {
    setBusy(true); setError(""); setNotice("");
    try {
      if (!accessibilityDisclosureAccepted) {
        setError(ar ? "قبل المتابعة، لازم توافق إن خدمة إمكانية الوصول قد تقرأ عناصر الشاشة وتنفّذ نقرات أو إدخال نص ضمن النطاق الذي تختاره. الجلسة لا تبدأ إلا بطلبك ويمكنك إيقافها." : "Before continuing, acknowledge that Accessibility may read on-screen elements and perform taps or text entry within your selected scope. The session starts only on your request and can be stopped.");
        return;
      }
      const current = await sarahLiveControl.getStatus();
      setStatus(current);
      if (!current.accessibilityEnabled) {
        await sarahLiveControl.openAccessibilitySettings();
        setNotice(ar ? "فعّل Sarah Live من قائمة خدمات إمكانية الوصول، ثم ارجع لهذه الصفحة." : "Enable Sarah Live in Accessibility Services, then return here.");
        return;
      }
      await sarahLiveControl.startSession(scope);
      setNotice(ar ? "بدأت جلسة Sarah Live. الأيقونة العائمة أصبحت متاحة." : "Sarah Live session started. The floating orb is now available.");
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : (ar ? "تعذر بدء الجلسة." : "Could not start the session."));
    } finally { setBusy(false); }
  };

  const stop = async () => {
    setBusy(true); setError(""); setNotice("");
    try {
      await sarahLiveControl.stopSession();
      setNotice(ar ? "تم إيقاف جلسة التحكم." : "The control session has stopped.");
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : (ar ? "تعذر إيقاف الجلسة." : "Could not stop the session."));
    } finally { setBusy(false); }
  };

  if (!sarahLiveControl.isNative()) {
    return (
      <div className="mt-5 rounded-2xl border border-gray-200 dark:border-[#17443c] p-4 space-y-2">
        <div className="flex items-center gap-2 font-bold text-gray-900 dark:text-[#daf1de]"><Activity className="w-5 h-5 text-emerald-600" />Sarah Live</div>
        <p className="text-sm text-gray-500 dark:text-[#8eb698]">{ar ? "التحكم المرئي والعائم متاح في نسخة Android APK فقط." : "Visual and floating control is available in the Android APK only."}</p>
      </div>
    );
  }

  return (
    <div className="mt-5 rounded-2xl border border-emerald-200 dark:border-[#17443c] bg-white dark:bg-[#08231e] p-4 space-y-4">
      <div className="flex items-center gap-2">
        <div className="w-9 h-9 rounded-xl bg-emerald-50 dark:bg-[#123832] flex items-center justify-center text-emerald-700 dark:text-[#8eb698]"><Activity className="w-5 h-5" /></div>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-bold text-gray-900 dark:text-[#daf1de]">Sarah Live</h3>
          <p className="text-xs text-gray-500 dark:text-[#8eb698]">{ar ? "تحكم مباشر تفاعلي — مستقل عن عقل سارة الحالي" : "Live interactive control — separate from Sarah's current agent"}</p>
        </div>
        {status?.sessionActive && <span className="rounded-full bg-emerald-100 dark:bg-emerald-900/30 px-2 py-1 text-[10px] font-bold text-emerald-800 dark:text-emerald-200">{ar ? "جلسة نشطة" : "Active"}</span>}
      </div>

      <div className="rounded-xl border border-sky-200 dark:border-[#17443c] bg-sky-50/50 dark:bg-[#071f1b] p-3 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-sm font-bold text-gray-900 dark:text-[#daf1de]">{ar ? "مزود الصوت والرؤية المباشر — Sarah Live" : "Sarah Live real-time voice & vision provider"}</div>
            <p className="mt-1 text-[11px] leading-5 text-gray-600 dark:text-[#8eb698]">{ar ? "مفتاح مستقل واحد لـ Gemini Live. الصوت والنص والأدوات والصورة ضمن جلسة مباشرة واحدة؛ لا يستخدم مفاتيح STT أو TTS المنفصلة." : "One dedicated Gemini Live key for live audio, text, tools and vision. It does not use the separate STT or TTS keys."}</p>
          </div>
          {providerConfig?.enabled && <span className="rounded-full bg-emerald-100 dark:bg-emerald-900/30 px-2 py-1 text-[10px] font-bold text-emerald-800 dark:text-emerald-200">{ar ? "مفعّل" : "Enabled"}</span>}
        </div>
        <div className="text-xs text-gray-600 dark:text-[#8eb698]">{ar ? "المزود: Google Gemini Live 1 · النموذج: gemini-live-1 · الاتصال: WebRTC مباشر" : "Provider: Google Gemini Live 1 · Model: gemini-live-1 · Transport: direct WebRTC"}
        <p className="text-[10px] leading-5 text-amber-700 dark:text-amber-200">{ar ? "ملاحظة: Gemini Live يتطلب مفتاح API من مشروع Google AI Studio على خطة مدفوعة. أنشئ مفتاحاً مخصصاً لسارة لايف، ولا تستخدم مفتاح عقل سارة الحالي." : "Note: Gemini Live requires an API key from a paid-tier Google AI Studio project. Create a dedicated key for Sarah Live; do not reuse Sarah's existing key."}</p></div>
        <label className="block space-y-1">
          <span className="text-xs font-semibold text-gray-700 dark:text-[#daf1de]">{ar ? "مفتاح API الخاص بسارة لايف" : "Sarah Live API key"}</span>
          <input type="password" autoComplete="off" value={liveApiKey} onChange={(event) => setLiveApiKey(event.target.value)} placeholder={providerConfig?.hasApiKey ? (ar ? "مفتاح محفوظ — اكتب مفتاحاً جديداً للاستبدال" : "Key saved — enter a new key to replace it") : "AIza…"} className="w-full rounded-lg border border-gray-300 dark:border-[#24554b] bg-white dark:bg-[#0b3029] px-3 py-2 text-sm text-gray-900 dark:text-[#daf1de]" />
        </label>
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-gray-600 dark:text-[#8eb698]">
          <span>{ar ? "حالة المفتاح:" : "Key:"} {providerConfig?.hasApiKey ? (ar ? "محفوظ بالخادم" : "Stored on server") : (ar ? "غير مضاف" : "Not configured")}</span>
          <span>·</span>
          <span>{ar ? "اختبار الاتصال:" : "Connection test:"} {providerConfig?.lastTestStatus === "connected" ? (ar ? "ناجح" : "Passed") : providerConfig?.lastTestStatus === "failed" ? (ar ? "فشل" : "Failed") : (ar ? "لم يُختبر" : "Not tested")}</span>
        </div>
        {providerError && <p role="alert" className="text-xs text-red-600 dark:text-red-300">{providerError}</p>}
        {providerNotice && <p role="status" className="text-xs text-emerald-700 dark:text-emerald-300">{providerNotice}</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => void saveLiveApi()} disabled={providerBusy} className="rounded-lg bg-emerald-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">{ar ? "حفظ مفتاح Sarah Live" : "Save Sarah Live key"}</button>
          <button type="button" onClick={() => void testLiveApi()} disabled={providerBusy || !providerConfig?.hasApiKey} className="rounded-lg border border-gray-300 dark:border-[#24554b] px-3 py-2 text-xs font-semibold text-gray-700 dark:text-[#daf1de] disabled:opacity-50">{ar ? "اختبار API" : "Test API"}</button>
          <button type="button" onClick={() => void toggleLiveApi(!providerConfig?.enabled)} disabled={providerBusy || !providerConfig?.hasApiKey || (providerConfig?.lastTestStatus !== "connected" && !providerConfig?.enabled)} className="rounded-lg border border-gray-300 dark:border-[#24554b] px-3 py-2 text-xs font-semibold text-gray-700 dark:text-[#daf1de] disabled:opacity-50">{providerConfig?.enabled ? (ar ? "إيقاف المزود" : "Disable provider") : (ar ? "تفعيل المزود" : "Enable provider")}</button>
        </div>
        <p className="text-[10px] leading-5 text-gray-500 dark:text-[#8eb698]">{ar ? "المفتاح الأصلي لا يصل إلى الهاتف؛ يبقى في Vault على الخادم، والتطبيق يحصل على تصريح جلسة قصير العمر فقط." : "The master key never reaches the phone; it stays in server Vault and the app receives only a short-lived session credential."}</p>
      </div>

      <div className="space-y-2">
        <label className="flex items-start gap-3 rounded-xl border border-gray-200 dark:border-[#17443c] p-3 cursor-pointer">
          <input type="radio" name="sarah-live-scope" checked={scope === "APP_ONLY"} onChange={() => setScope("APP_ONLY")} className="mt-1 accent-emerald-600" />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-[#daf1de]"><Smartphone className="w-4 h-4" />{ar ? "داخل نقطة الشحن فقط" : "ChargerPointNew only"}</span>
            <span className="block mt-1 text-xs leading-5 text-gray-500 dark:text-[#8eb698]">{ar ? "يسمح لسارة بالتنقل والتفاعل مع واجهات التطبيق، ويمنعها النظام من التحكم بأي تطبيق آخر." : "Sarah can navigate and interact with ChargerPointNew, while native policy blocks other apps."}</span>
          </span>
        </label>
        <label className="flex items-start gap-3 rounded-xl border border-gray-200 dark:border-[#17443c] p-3 cursor-pointer">
          <input type="radio" name="sarah-live-scope" checked={scope === "DEVICE_WIDE"} onChange={() => setScope("DEVICE_WIDE")} className="mt-1 accent-emerald-600" />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-[#daf1de]"><Eye className="w-4 h-4" />{ar ? "الهاتف بالكامل" : "Entire phone"}</span>
            <span className="block mt-1 text-xs leading-5 text-gray-500 dark:text-[#8eb698]">{ar ? "يسمح بالتفاعل مع التطبيقات الأخرى وواجهات Android ضمن صلاحيات النظام." : "Allows interaction with other apps and Android UI within system permissions."}</span>
          </span>
        </label>
      </div>

      <label className="flex items-start gap-2 rounded-xl border border-amber-200 dark:border-amber-900/50 bg-amber-50/70 dark:bg-amber-950/20 p-3 text-xs leading-5 text-gray-700 dark:text-amber-100 cursor-pointer">
        <input type="checkbox" checked={accessibilityDisclosureAccepted} onChange={(event) => setAccessibilityDisclosureAccepted(event.target.checked)} className="mt-1 accent-emerald-600" />
        <span>{ar ? "أفهم أن خدمة إمكانية الوصول تستطيع قراءة عناصر الشاشة وتنفيذ التفاعلات المطلوبة. في وضع الهاتف بالكامل قد تشمل تطبيقات أخرى، ولن أفعّل الجلسة إلا وأنا واعٍ بذلك." : "I understand Accessibility can read screen elements and perform requested interactions. Entire phone mode may include other apps, and I will only start a session knowingly."}</span>
      </label>

      <div className="rounded-xl bg-gray-50 dark:bg-[#071f1b] p-3 space-y-2 text-xs">
        <div className="flex items-center gap-2 text-gray-700 dark:text-[#daf1de]">
          {status?.accessibilityEnabled ? <CheckCircle2 className="w-4 h-4 text-emerald-600" /> : <AlertTriangle className="w-4 h-4 text-amber-600" />}
          {ar ? "خدمة إمكانية الوصول" : "Accessibility service"}: {status?.accessibilityEnabled ? (ar ? "مفعّلة" : "Enabled") : (ar ? "غير مفعّلة" : "Not enabled")}
        </div>
        <div className="flex items-center gap-2 text-gray-700 dark:text-[#daf1de]">
          {status?.serviceConnected ? <CheckCircle2 className="w-4 h-4 text-emerald-600" /> : <AlertTriangle className="w-4 h-4 text-amber-600" />}
          {ar ? "اتصال محرك التحكم" : "Control engine"}: {status?.serviceConnected ? (ar ? "متصل" : "Connected") : (ar ? "غير متصل" : "Disconnected")}
        </div>
        <p className="text-gray-500 dark:text-[#8eb698]">{ar ? "مشاركة الشاشة تعتمد على تفعيل خدمة إمكانية الوصول، ولا تبدأ إلا عند ضغط زر المشاركة. الميكروفون لن يعمل إلا بعد بدء جلسة صوتية واضحة." : "Screen sharing uses the enabled Accessibility service and starts only when you tap the share button. The microphone only starts with an explicit voice session."}</p>
      </div>

      {orbPanelOpen && <div className="rounded-xl border border-emerald-300 dark:border-[#24554b] bg-emerald-50/60 dark:bg-[#071f1b] p-3 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="text-sm font-bold text-gray-900 dark:text-[#daf1de]">{ar ? "لوحة Sarah Live" : "Sarah Live panel"}</div>
          <button type="button" onClick={() => setOrbPanelOpen(false)} className="text-xs text-gray-500">{ar ? "إغلاق" : "Close"}</button>
        </div>
        <div className="flex items-center justify-between gap-2 text-xs text-gray-600 dark:text-[#8eb698]">
          <span>{observation?.packageName || (ar ? "لم تُقرأ الشاشة بعد" : "Screen not observed yet")}</span>
          <button type="button" onClick={() => void observeNow()} disabled={busy} className="underline">{ar ? "تحديث الشاشة" : "Refresh screen"}</button>
        </div>
        <div className="max-h-56 overflow-y-auto space-y-1">
          {(observation?.elements || []).filter((item) => item.enabled && item.clickable && !item.password && (item.text || item.description)).slice(0, 30).map((item) => {
            const label = item.text || item.description;
            return <button key={item.index} type="button" disabled={busy} onClick={() => void tapObservedLabel(label)} className="block w-full rounded-lg border border-gray-200 dark:border-[#17443c] bg-white dark:bg-[#0b3029] px-3 py-2 text-start text-xs text-gray-800 dark:text-[#daf1de]">{label}</button>;
          })}
          {(!observation || observation.elements.filter((item) => item.enabled && item.clickable && !item.password && (item.text || item.description)).length === 0) && <p className="text-xs text-gray-500">{ar ? "لا توجد عناصر نقر واضحة في الشاشة الحالية." : "No clear clickable elements were found on the current screen."}</p>}
        </div>
        <p className="text-[10px] leading-5 text-gray-500 dark:text-[#8eb698]">{ar ? "هذه لوحة تحكم أولية للعناصر المرئية. كل نقرة تُطابق النص بشكل فريد داخل Android؛ لا يوجد بعد اتصال محادثة صوتية أو رؤية بالذكاء الاصطناعي." : "This is an initial accessible-element control panel. Android requires a unique text match for each tap; AI voice conversation and vision are not connected yet."}</p>
      </div>}

      {error && <p role="alert" className="text-xs text-red-600 dark:text-red-300">{error}</p>}
      {notice && <p role="status" className="text-xs text-emerald-700 dark:text-emerald-300">{notice}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={() => void enable()} isLoading={busy} disabled={busy || !!status?.sessionActive || !accessibilityDisclosureAccepted}>
          <Mic className="w-4 h-4" />{ar ? "تفعيل وبدء Sarah Live" : "Enable & start Sarah Live"}
        </Button>
        <Button type="button" variant="outline" onClick={() => void stop()} isLoading={busy} disabled={busy || !status?.sessionActive}>
          <CircleStop className="w-4 h-4" />{ar ? "إيقاف التحكم" : "Stop control"}
        </Button>
        <Button type="button" variant="outline" onClick={() => void refresh()} disabled={busy}>
          {ar ? "تحديث الحالة" : "Refresh status"}
        </Button>
      </div>
      <p className="text-[11px] leading-5 text-gray-500 dark:text-[#8eb698]">{ar ? "الأيقونة العائمة تظهر أثناء جلسة بدأتها أنت، ويمكنك إيقافها فوراً. لا يوجد استماع خفي أو تحكم تلقائي بعد إغلاق الجلسة." : "The floating orb appears only in a session you started. You can stop it immediately; there is no hidden listening or control after the session ends."}</p>
    </div>
  );
};
