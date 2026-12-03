import { config } from "../../config/env";
import { createClient } from "@supabase/supabase-js";
import { getFreshSupabaseAuthToken, getStoredSupabaseAuthSession } from "../supabase/client";
import { resolveSarahError, type SarahErrorDefinition } from "./sarahErrorCatalog";
import { recordSarahDiagnostic } from "./sarahDiagnosticsJournal";


export class SarahServiceError extends Error {
  readonly code: string;
  readonly category: SarahErrorDefinition["category"];
  readonly retryable: boolean;
  readonly executionOutcome: SarahErrorDefinition["executionOutcome"];
  readonly nextAction: string;

  constructor(definition: SarahErrorDefinition) {
    super(definition.message);
    this.name = "SarahServiceError";
    this.code = definition.code;
    this.category = definition.category;
    this.retryable = definition.retryable;
    this.executionOutcome = definition.executionOutcome;
    this.nextAction = definition.nextAction;
  }
}

export interface SarahPendingBinAction {
  token: string;
  name: string;
  args: Record<string, unknown>;
  actionRequestId: string;
}

export interface SarahPartialProgressStep {
  capability: string;
  status: "succeeded" | "failed" | "not_executed" | "waiting_confirmation" | "pending" | "unknown";
  reasonCode?: string;
}

export class SarahPartialTaskError extends Error {
  readonly partialSummary: string;
  readonly errorCode: string;
  constructor(errorCode: string, partialSummary: string) {
    super(errorCode);
    this.name = "SarahPartialTaskError";
    this.errorCode = errorCode;
    this.partialSummary = partialSummary;
  }
}

const formatPartialProgress = (value: unknown): string | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rawSteps = (value as Record<string, unknown>).steps;
  if (!Array.isArray(rawSteps)) return null;
  const labels: Record<string, string> = {
    lookup_customers: "البحث عن العملاء",
    list_customers_with_phone: "جلب أرقام الهواتف",
    get_customer_orders: "قراءة الطلبات",
    create_order_for_customer: "إنشاء الطلب",
    add_items_to_order: "إضافة عناصر للطلب",
    deliver_order_item: "تسليم العنصر",
    record_customer_payment: "تسجيل الدفعة",
    record_and_approve_customer_payment: "تسجيل واعتماد الدفعة",
    approve_payment_submission: "اعتماد الدفعة المعلّقة",
    reject_payment_submission: "رفض الدفعة المعلّقة",
    adjust_customer_finances: "التعديل المالي",
    create_customer_goal: "إنشاء الهدف",
    update_customer_goal: "تعديل الهدف",
    approve_customer_goal_request: "اعتماد طلب الهدف",
    send_sms: "إرسال الرسالة النصية",
    update_business_hours: "تعديل ساعات العمل",
    update_jawwal_pay_recipient: "تعديل رقم جوال باي",
    get_customer_profile: "قراءة ملف العميل",
    lookup_customer_accounts: "البحث عن حساب العميل",
    set_customer_active_status: "تغيير حالة العميل",
    update_customer_profile: "تعديل بيانات العميل",
    update_customer_protected_settings: "تعديل إعدادات العميل المحمية",
    create_device_type: "إضافة نوع جهاز",
    update_device_type: "تعديل نوع جهاز",
    retire_device_type: "إيقاف نوع جهاز",
    create_customer: "إضافة عميل",
    get_device_catalog: "قراءة قائمة الأجهزة",
    get_financial_summary: "قراءة الملخص المالي",
    list_pending_payments: "قراءة الدفعات المعلّقة",
    list_customers_above_debt_threshold: "قراءة العملاء المتجاوزين حد الدين",
    get_customer_financial_summary: "قراءة ملخص العميل المالي",
    get_customer_financial_history: "قراءة السجل المالي للعميل",
    get_business_day_orders: "قراءة طلبات اليوم",
    renumber_day_orders: "إعادة ترتيب أرقام الطلبات",
    create_order_with_items: "إنشاء طلب بعناصره",
    add_item_to_existing_order: "إضافة عنصر إلى طلب قائم",
    cancel_order_item: "إلغاء عنصر من الطلب",
    cancel_order: "إلغاء الطلب",
    list_customer_history_requests: "قراءة طلبات سجل العملاء",
    review_customer_history_request: "مراجعة طلب سجل عميل",
    get_customer_goal_proposal: "قراءة مقترح الهدف",
    approve_goal_request: "اعتماد طلب هدف",
    reject_goal_request: "رفض طلب هدف",
    cancel_customer_goal: "إلغاء هدف العميل",
    review_goal_cancellation: "مراجعة إلغاء الهدف",
    list_subordinate_admins: "قراءة حسابات الإداريين",
    get_admin_custom_permissions: "قراءة صلاحيات الإداري",
    get_admin_audit_logs: "قراءة سجل التدقيق",
    set_admin_permission: "تعديل صلاحية إداري",
    suspend_admin: "إيقاف حساب إداري",
    activate_admin: "تفعيل حساب إداري",
    get_business_hours_settings: "قراءة ساعات العمل",
    get_local_sync_status: "قراءة حالة المزامنة",
    request_manual_sync: "تنفيذ المزامنة اليدوية",
    get_sarah_ai_provider_settings: "قراءة إعدادات سارة",
    update_sarah_ai_provider_settings: "تعديل إعدادات سارة",
    test_sarah_ai_provider_connection: "فحص اتصال سارة",
    clear_sarah_ai_provider_settings: "تعطيل إعدادات سارة",
    get_goals_overview: "قراءة الأهداف وطلباتها",
  };
  const groups: Record<SarahPartialProgressStep["status"], string[]> = {
    succeeded: [], failed: [], not_executed: [], waiting_confirmation: [], pending: [], unknown: [],
  };
  const failureReasons: Record<string, string> = {
    AI_CAPABILITY_PERMISSION_REQUIRED: "الصلاحية المطلوبة غير متاحة",
    AI_CAPABILITY_PERMISSION_REVOKED: "تم رفض العملية بسبب الصلاحيات",
    AI_CAPABILITY_TARGET_NOT_FOUND: "العميل أو الطلب أو العنصر غير موجود",
    AI_CAPABILITY_STALE_DATA: "البيانات تغيرت منذ قراءتها",
    AI_CAPABILITY_DATABASE_RULE_REJECTED: "قاعدة عمل في قاعدة البيانات منعت التنفيذ",
    AI_CAPABILITY_CONFLICT: "يوجد تعارض في حالة السجل",
    AI_CAPABILITY_INPUT_INVALID: "البيانات المدخلة غير صحيحة",
    BIN_REQUIRED: "تحتاج إلى تأكيد أمني",
    BIN_INVALID: "رمز التأكيد غير صحيح",
    ACTION_FAILED: "تعذر تنفيذ العملية لسبب غير محدد",
    MUTATION_SUCCESS_NOT_VERIFIED: "لم يصل تأكيد صريح من قاعدة البيانات على نجاح التعديل",
  };
  for (const item of rawSteps) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const step = item as Record<string, unknown>;
    const capability = typeof step.capability === "string" ? step.capability : "";
    const status = step.status;
    if (!capability || typeof status !== "string" || !(status in groups)) continue;
    const label = labels[capability] || "عملية أخرى";
    if (status === "failed") {
      const reasonCode = typeof step.reasonCode === "string" ? step.reasonCode : "";
      groups.failed.push(`${label}${failureReasons[reasonCode] ? `: ${failureReasons[reasonCode]}` : ""}`);
    } else {
      groups[status as SarahPartialProgressStep["status"]].push(label);
    }
  }
  if (!groups.succeeded.length && !groups.failed.length && !groups.not_executed.length && !groups.waiting_confirmation.length && !groups.pending.length && !groups.unknown.length) return null;
  const lines = ["ملخص التنفيذ قبل التوقف:"];
  if (groups.succeeded.length) lines.push(`نجح: ${groups.succeeded.join("، ")}.`);
  if (groups.failed.length) lines.push(`فشل: ${groups.failed.join("، ")}.`);
  if (groups.not_executed.length) lines.push(`لم يُنفّذ: ${groups.not_executed.join("، ")}.`);
  if (groups.waiting_confirmation.length) lines.push(`بانتظار التأكيد الأمني: ${groups.waiting_confirmation.join("، ")}.`);
  if (groups.pending.length) lines.push(`بانتظار التنفيذ: ${groups.pending.join("، ")}.`);
  if (groups.unknown.length) lines.push(`النتيجة غير محسومة: ${groups.unknown.join("، ")}.`);
  if (groups.unknown.length) {
    lines.push("لا تعِد أي تعديل الآن؛ يجب فحص حالة السجل أولًا.");
  } else {
    lines.push("حُفظ تقدم المهمة. عند طلب «أعد المحاولة» سأستكمل الخطوات غير المكتملة فقط، ولن أعيد الخطوات الناجحة.");
  }
  return lines.join("\n");
};

export interface SarahTaskProgress {
  status: string;
  phase: string;
  currentCapability: string;
  steps: Array<{ capability: string; status: string }>;
  failureCode: string;
  providerError: string;
  providerRetryCount: number;
  updatedAt: string | null;
}

export function normalizeSarahTaskProgressBroadcast(
  message: unknown,
  expectedRequestId: string,
  previousVersion = 0,
): { version: number; progress: SarahTaskProgress } | null {
  if (!message || typeof message !== "object" || Array.isArray(message)) return null;
  const wrapper = message as Record<string, unknown>;
  const raw = wrapper.payload && typeof wrapper.payload === "object" && !Array.isArray(wrapper.payload)
    ? wrapper.payload as Record<string, unknown>
    : null;
  if (!raw || raw.request_id !== expectedRequestId) return null;
  const version = Number(raw.version);
  if (!Number.isSafeInteger(version) || version <= previousVersion) return null;
  const ledger = Array.isArray(raw.step_ledger) ? raw.step_ledger : [];
  const steps = ledger.slice(-24).flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const step = item as Record<string, unknown>;
    if (typeof step.capability !== "string" || typeof step.status !== "string") return [];
    return [{ capability: step.capability.slice(0, 80), status: step.status.slice(0, 32) }];
  });
  return {
    version,
    progress: {
      status: typeof raw.status === "string" ? raw.status : "RUNNING",
      phase: typeof raw.phase === "string" ? raw.phase : "INITIAL",
      currentCapability: typeof raw.current_capability === "string" ? raw.current_capability : "",
      steps,
      failureCode: typeof raw.failure_code === "string" ? raw.failure_code : "",
      providerError: typeof raw.last_provider_error === "string" ? raw.last_provider_error : "",
      providerRetryCount: typeof raw.provider_retry_count === "number"
        ? Math.max(0, Math.min(10, Math.trunc(raw.provider_retry_count))) : 0,
      updatedAt: typeof raw.updated_at === "string" ? raw.updated_at : null,
    },
  };
}


export interface SarahChatResponse {
  answer: string;
  modelId: string;
  requiresBin?: boolean;
  pendingAction?: SarahPendingBinAction;
  binError?: "BIN_INVALID" | "BIN_VERIFICATION_UNAVAILABLE";
  requiresLocalSms?: boolean;
  localSmsAction?: SarahPendingBinAction;
  requiresLocalSync?: boolean;
  localSyncAction?: "manual_sync";
  taskPending?: boolean;
  confirmationApplied?: boolean;
  executionOutcome?: string;
  retryAfterMs?: number;
}

export interface SarahLocalSyncContext {
  online: boolean;
  pendingCount: number;
  blockedCount: number;
  failedCount: number;
  binRequiredCount: number;
  lastPulledAt: string | null;
  recentErrorClasses: string[];
}

export interface SarahLocalSyncActionResult {
  action: "manual_sync";
  success: boolean;
  pushed?: number;
  pulled?: number;
  errorCode?: "NETWORK_OFFLINE" | "SYNC_ALREADY_IN_PROGRESS" | "SYNC_FAILED";
}

export interface SarahChatClientContext {
  localSyncContext?: SarahLocalSyncContext;
  localSyncActionResult?: SarahLocalSyncActionResult;
  localSmsActionResult?: { actionRequestId: string; submitted: boolean; parts?: number; subscriptionId?: number; errorCode?: string };
}

const endpoint = () => {
  if (!config.supabaseUrl || !config.supabaseAnonKey) throw new Error("SUPABASE_NOT_CONFIGURED");
  return `${config.supabaseUrl.replace(/\/+$/, "")}/functions/v1/sarah-ai-chat`;
};

const tokenSubject = (token: string): string => {
  try {
    const encoded = token.split(".")[1];
    if (!encoded) return "";
    const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")));
    return typeof payload.sub === "string" ? payload.sub : "";
  } catch {
    return "";
  }
};

export const sarahChatService = {

  async subscribeToProgress(
    expectedAuthUserId: string,
    requestId: string,
    onProgress: (progress: SarahTaskProgress) => void,
  ): Promise<{ ready: Promise<boolean>; unsubscribe: () => void }> {
    const noSubscription = { ready: Promise.resolve(false), unsubscribe: () => undefined };
    if (!expectedAuthUserId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)
      || !config.supabaseUrl || !config.supabaseAnonKey) return noSubscription;
    const before = getStoredSupabaseAuthSession();
    if (before?.user?.id !== expectedAuthUserId) return noSubscription;
    const session = await getFreshSupabaseAuthToken();
    const after = getStoredSupabaseAuthSession();
    if (!session.token || tokenSubject(session.token) !== expectedAuthUserId || after?.user?.id !== expectedAuthUserId) {
      return noSubscription;
    }

    const client = createClient(config.supabaseUrl, config.supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: `Bearer ${session.token}` } },
    });
    await client.realtime.setAuth(session.token);
    const topic = `sarah-task:${expectedAuthUserId}`;
    let closed = false;
    let lastVersion = 0;
    let readySettled = false;
    let readyResolve: (value: boolean) => void = () => undefined;
    const ready = new Promise<boolean>((resolve) => { readyResolve = resolve; });
    const readyTimer = window.setTimeout(() => {
      if (!readySettled) { readySettled = true; readyResolve(false); }
    }, 2500);
    const channel = client.channel(topic, { config: { private: true } });
    channel.on("broadcast", { event: "task_progress" }, (message) => {
      if (closed || getStoredSupabaseAuthSession()?.user?.id !== expectedAuthUserId) return;
      const normalized = normalizeSarahTaskProgressBroadcast(message, requestId, lastVersion);
      if (!normalized) return;
      lastVersion = normalized.version;
      onProgress(normalized.progress);
    });
    channel.subscribe((status) => {
      if (readySettled) return;
      if (status === "SUBSCRIBED") {
        readySettled = true;
        window.clearTimeout(readyTimer);
        readyResolve(true);
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        readySettled = true;
        window.clearTimeout(readyTimer);
        readyResolve(false);
      }
    });
    const onAuthTokenUpdated = (event: Event) => {
      const updatedUserId = (event as CustomEvent<{ userId?: string }>).detail?.userId;
      if (updatedUserId !== expectedAuthUserId || getStoredSupabaseAuthSession()?.user?.id !== expectedAuthUserId) return;
      const latest = getStoredSupabaseAuthSession()?.access_token;
      if (latest) void client.realtime.setAuth(latest);
    };
    if (typeof window !== "undefined") window.addEventListener("cp-supabase-auth-token-updated", onAuthTokenUpdated);
    return {
      ready,
      unsubscribe: () => {
        if (closed) return;
        closed = true;
        window.clearTimeout(readyTimer);
        if (!readySettled) { readySettled = true; readyResolve(false); }
        if (typeof window !== "undefined") window.removeEventListener("cp-supabase-auth-token-updated", onAuthTokenUpdated);
        void client.removeChannel(channel).catch(() => undefined);
      },
    };
  },
  async prepareSession(expectedAuthUserId: string): Promise<void> {
    const startedAt = performance.now();
    const before = getStoredSupabaseAuthSession();
    if (!expectedAuthUserId || before?.user?.id !== expectedAuthUserId) throw new Error("ACCOUNT_CHANGED");
    const session = await getFreshSupabaseAuthToken();
    const after = getStoredSupabaseAuthSession();
    if (!session.token) throw new Error(session.reason || "AUTH_SESSION_REQUIRED");
    if (tokenSubject(session.token) !== expectedAuthUserId || after?.user?.id !== expectedAuthUserId) {
      throw new Error("ACCOUNT_CHANGED");
    }
    const durationMs = Math.round(performance.now() - startedAt);
    console.info("[SarahClientTiming]", { stage: "chat_open_session_prepare", durationMs, available: true });
    recordSarahDiagnostic("timing", "SARAH_TIMING_CHAT_OPEN_SESSION", `durationMs=${durationMs}`);

    // Reuse the already refreshed, identity-checked token for a read-only server preflight.
    // The server rechecks current DB permissions and never returns provider credentials.
    const preflightStartedAt = performance.now();
    try {
      const response = await fetch(endpoint(), {
        method: "POST",
        headers: {
          apikey: config.supabaseAnonKey,
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ preflightOnly: true }),
        cache: "no-store",
        signal: AbortSignal.timeout(12000),
      });
      const result = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok || result?.ok !== true || result.ready !== true) {
        throw new Error(typeof result?.error === "string" ? result.error : `AI_PREFLIGHT_HTTP_${response.status}`);
      }
      console.info("[SarahClientTiming]", {
        stage: "provider_preflight_ready",
        durationMs: Math.round(performance.now() - preflightStartedAt),
        modelId: typeof result.modelId === "string" ? result.modelId : "configured",
      });
      recordSarahDiagnostic("timing", "SARAH_TIMING_PROVIDER_PREFLIGHT", `durationMs=${Math.round(performance.now() - preflightStartedAt)}`);
    } catch (error) {
      console.warn("[SarahClientTiming]", {
        stage: "provider_preflight_unavailable",
        durationMs: Math.round(performance.now() - preflightStartedAt),
        errorCode: error instanceof Error ? error.message.slice(0, 80) : "UNKNOWN",
      });
      // A warm-up failure must not block a real message; the normal request keeps
      // its full server-side authentication, permission and provider checks.
    }
  },

  async getProgress(
    expectedAuthUserId: string,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<SarahTaskProgress | null> {
    if (!expectedAuthUserId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) {
      return null;
    }
    const before = getStoredSupabaseAuthSession();
    if (before?.user?.id !== expectedAuthUserId) return null;
    const session = await getFreshSupabaseAuthToken();
    if (!session.token) return null;
    const after = getStoredSupabaseAuthSession();
    if (tokenSubject(session.token) !== expectedAuthUserId || after?.user?.id !== expectedAuthUserId) return null;

    const response = await fetch(endpoint(), {
      method: "POST",
      headers: {
        apikey: config.supabaseAnonKey,
        Authorization: `Bearer ${session.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ progressOnly: true, requestId }),
      cache: "no-store",
      signal,
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      console.warn("[SarahClientTiming]", { requestId, stage: "task_progress_http_failure", status: response.status });
      throw new Error(`AI_PROGRESS_HTTP_${response.status}`);
    }
    const data = await response.json().catch(() => null) as Record<string, unknown> | null;
    const raw = data?.progress && typeof data.progress === "object" && !Array.isArray(data.progress)
      ? data.progress as Record<string, unknown>
      : null;
    if (data?.ok !== true || !raw) {
      console.warn("[SarahClientTiming]", { requestId, stage: "task_progress_invalid_response" });
      throw new Error("AI_PROGRESS_RESPONSE_INVALID");
    }
    const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
    return {
      status: typeof raw.status === "string" ? raw.status : "RUNNING",
      phase: typeof raw.phase === "string" ? raw.phase : "INITIAL",
      currentCapability: typeof raw.currentCapability === "string" ? raw.currentCapability : "",
      steps: rawSteps.slice(0, 24).flatMap((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return [];
        const step = item as Record<string, unknown>;
        if (typeof step.capability !== "string" || typeof step.status !== "string") return [];
        return [{ capability: step.capability.slice(0, 80), status: step.status.slice(0, 32) }];
      }),
      failureCode: typeof raw.failureCode === "string" ? raw.failureCode : "",
      providerError: typeof raw.providerError === "string" ? raw.providerError : "",
      providerRetryCount: typeof raw.providerRetryCount === "number" && Number.isSafeInteger(raw.providerRetryCount)
        ? Math.max(0, Math.min(10, raw.providerRetryCount))
        : 0,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
    };
  },

  async send(
    text: string,
    expectedAuthUserId: string,
    history: { role: "user" | "assistant"; text: string }[] = [],
    requestId?: string,
    bin?: string,
    clientContext?: SarahChatClientContext,
    confirmationAction?: SarahPendingBinAction,
    resumeTask = false,
  ): Promise<SarahChatResponse> {
    const clean = text.trim();
    if (!clean) throw new Error("TEXT_REQUIRED");
    if (clean.length > 20000) throw new Error("TEXT_TOO_LARGE");
    if (!expectedAuthUserId) throw new Error("AUTH_IDENTITY_REQUIRED");

    const stableRequestId = requestId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)
      ? requestId
      : crypto.randomUUID();

    // Capture and re-check the selected Auth identity around token refresh.
    // Account switches can occur while getFreshSupabaseAuthToken awaits a refresh.
    const before = getStoredSupabaseAuthSession();
    if (before?.user?.id !== expectedAuthUserId) throw new Error("ACCOUNT_CHANGED");

    const tokenStartedAt = performance.now();
    const session = await getFreshSupabaseAuthToken();
    const authDurationMs = Math.round(performance.now() - tokenStartedAt);
    console.info("[SarahClientTiming]", { requestId: stableRequestId, stage: "auth_token", durationMs: authDurationMs, available: Boolean(session.token) });
    recordSarahDiagnostic("timing", "SARAH_TIMING_AUTH_TOKEN", `durationMs=${authDurationMs}`);
    if (!session.token) throw new Error(session.reason || "AUTH_SESSION_REQUIRED");

    const after = getStoredSupabaseAuthSession();
    if (tokenSubject(session.token) !== expectedAuthUserId || after?.user?.id !== expectedAuthUserId) {
      throw new Error("ACCOUNT_CHANGED");
    }

    if (bin !== undefined && (!/^\d{4,}$/.test(bin) || bin.length > 32)) throw new Error("BIN_FORMAT_INVALID");

    const requestBody: Record<string, unknown> = {
      text: clean,
      history: history.slice(-20),
      requestId: stableRequestId,
    };
    // BIN is sent only as a separate transport field; never added to chat text/history.
    if (bin) requestBody.bin = bin;
    if (clientContext?.localSyncContext) requestBody.localSyncContext = clientContext.localSyncContext;
    if (clientContext?.localSyncActionResult) requestBody.localSyncActionResult = clientContext.localSyncActionResult;
    if (clientContext?.localSmsActionResult) requestBody.localSmsActionResult = clientContext.localSmsActionResult;
    if (confirmationAction) requestBody.confirmationAction = { token: confirmationAction.token };
    if (resumeTask) requestBody.resumeTask = true;

    const serializedRequestBody = JSON.stringify(requestBody);
    const networkStartedAt = performance.now();
    let response: Response;
    try {
      response = await fetch(endpoint(), {
        method: "POST",
        headers: {
          apikey: config.supabaseAnonKey,
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        // Stable across retries of the same queued message; used only for server-side
        // action idempotency and never included in the Gemini prompt/history.
        body: serializedRequestBody,
        cache: "no-store",
      });
      const httpDurationMs = Math.round(performance.now() - networkStartedAt);
      console.info("[SarahClientTiming]", { requestId: stableRequestId, stage: "chat_http_response", status: response.status, durationMs: httpDurationMs, requestBytes: new TextEncoder().encode(serializedRequestBody).length });
      if (httpDurationMs >= 500 || !response.ok) recordSarahDiagnostic("timing", "SARAH_TIMING_CHAT_HTTP", `durationMs=${httpDurationMs} status=${response.status}`);
    } catch (error) {
      console.warn("[SarahClientTiming]", { requestId: stableRequestId, stage: "chat_network_failure", durationMs: Math.round(performance.now() - networkStartedAt), errorName: error instanceof Error ? error.name : "UNKNOWN" });
      throw new Error("AI_SETTINGS_NETWORK_ERROR");
    }

    let data: Record<string, unknown>;
    try {
      data = await response.json();
    } catch {
      throw new Error("AI_SETTINGS_INVALID_RESPONSE");
    }
    if (response.status === 202 && data.ok === true && data.pending === true) {
      return {
        answer: "",
        modelId: "",
        taskPending: true,
        retryAfterMs: typeof data.retryAfterMs === "number"
          ? Math.max(250, Math.min(data.retryAfterMs, 5000))
          : 900,
      };
    }
    if (response.status === 428 && data.error === "LOCAL_SYNC_REQUIRED" && data.action === "manual_sync") {
      return { answer: "", modelId: "", requiresLocalSync: true, localSyncAction: "manual_sync" };
    }
    if (response.status === 428 && data.error === "LOCAL_SMS_REQUIRED") {
      const pending = data.pendingAction && typeof data.pendingAction === "object" && !Array.isArray(data.pendingAction)
        ? data.pendingAction as Record<string, unknown> : null;
      const pendingAction = pending && typeof pending.token === "string" && pending.token.length <= 12000
        && pending.name === "send_sms" && pending.args && typeof pending.args === "object" && !Array.isArray(pending.args)
        && typeof pending.actionRequestId === "string"
        ? { token: pending.token, name: pending.name, args: pending.args as Record<string, unknown>, actionRequestId: pending.actionRequestId }
        : undefined;
      return { answer: "", modelId: "", requiresLocalSms: true, localSmsAction: pendingAction };
    }
    if (response.status === 428 && data.error === "BIN_REQUIRED") {
      const pending = data.pendingAction && typeof data.pendingAction === "object" && !Array.isArray(data.pendingAction)
        ? data.pendingAction as Record<string, unknown>
        : null;
      const pendingAction = pending
        && typeof pending.token === "string"
        && pending.token.length <= 12000
        && typeof pending.name === "string"
        && pending.args && typeof pending.args === "object" && !Array.isArray(pending.args)
        && typeof pending.actionRequestId === "string"
        && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pending.actionRequestId)
        ? {
            token: pending.token,
            name: pending.name,
            args: pending.args as Record<string, unknown>,
            actionRequestId: pending.actionRequestId,
          }
        : undefined;
      return { answer: "", modelId: "", requiresBin: true, pendingAction };
    }
    if (response.status === 503 && data.error === "BIN_VERIFICATION_UNAVAILABLE") {
      const pending = data.pendingAction && typeof data.pendingAction === "object" && !Array.isArray(data.pendingAction)
        ? data.pendingAction as Record<string, unknown>
        : null;
      const pendingAction = pending
        && typeof pending.token === "string"
        && pending.token.length <= 12000
        && typeof pending.name === "string"
        && pending.args && typeof pending.args === "object" && !Array.isArray(pending.args)
        && typeof pending.actionRequestId === "string"
        && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pending.actionRequestId)
        ? {
            token: pending.token,
            name: pending.name,
            args: pending.args as Record<string, unknown>,
            actionRequestId: pending.actionRequestId,
          }
        : undefined;
      return {
        answer: "",
        modelId: "",
        requiresBin: true,
        pendingAction,
        binError: "BIN_VERIFICATION_UNAVAILABLE",
      };
    }
    if (response.status === 403 && data.error === "BIN_INVALID") {
      return { answer: "", modelId: "", requiresBin: true, binError: "BIN_INVALID" };
    }
    if (!response.ok || data.ok !== true) {
      const code = typeof data.error === "string" ? data.error : "AI_REQUEST_FAILED";
      const reasonCode = typeof data.reasonCode === "string" ? data.reasonCode : "";
      const partialSummary = formatPartialProgress(data.partialProgress);
      if (partialSummary) throw new SarahPartialTaskError(reasonCode || code, partialSummary);
      const errorDefinition = resolveSarahError(reasonCode || code, code);
      throw new SarahServiceError(errorDefinition);
    }
    if (typeof data.answer !== "string" || typeof data.modelId !== "string") {
      throw new Error("AI_SETTINGS_INVALID_RESPONSE");
    }
    return { answer: data.answer, modelId: data.modelId, confirmationApplied: confirmationAction ? data.confirmationApplied === true : false, executionOutcome: typeof data.executionOutcome === "string" ? data.executionOutcome : undefined };
  },
};
