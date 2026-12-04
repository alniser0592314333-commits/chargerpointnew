export type SarahStepStatus =
  | "succeeded"
  | "failed"
  | "not_executed"
  | "waiting_confirmation"
  | "pending"
  | "unknown";

export type SarahTaskOutcome =
  | "no_action_required"
  | "succeeded"
  | "partially_completed"
  | "failed"
  | "not_executed"
  | "waiting"
  | "in_progress"
  | "outcome_unknown";

export type SarahSuccessMode = "exists_true";

/** Exponential backoff for retryable provider responses, bounded to five seconds. */
export function providerRetryDelayMs(retryCount: number): number {
  const count = Number.isFinite(retryCount) ? Math.max(1, Math.min(4, Math.trunc(retryCount))) : 1;
  return Math.min(5000, 900 * (2 ** (count - 1)));
}

/**
 * Retryable provider/network interruptions stay pending until the provider
 * responds or a non-retryable error is returned. The count is diagnostic only;
 * it must never become a task-age or retry-limit failure condition.
 */
export function nextSarahRetryCount(retryCount: unknown): number {
  const current = typeof retryCount === "number" && Number.isSafeInteger(retryCount)
    ? Math.max(0, retryCount)
    : 0;
  return Math.min(Number.MAX_SAFE_INTEGER, current + 1);
}
/**
 * Recognize short Arabic/English follow-ups that ask whether a recent task
 * actually happened. These are history lookups, never permission to replay it.
 */
export function asksAboutActionOutcome(text: string): boolean {
  const value = text.normalize("NFKC").trim();
  if (!value) return false;
  const asksForOutcome = /(?:هل|أو\s*لا|او\s*لا|ولا|تأكد|تاكد|تأكدي|تاكدي|تأكدلي|تاكدلي|confirm\s+again|check\s+again|did\s+(?:it|you)|was\s+it|[?؟])/iu.test(value);
  const explicitFinancialReference = /(?:الدفعة|دفعة|الدفع|الرصيد|المبلغ|شيكل|فلوس|مستحق|payment|balance|credit|refund|money)/iu.test(value);
  const amountDeliveryQuestion = /(?:وصل|وصلو|وصلت|انضاف|انحط|نزل).*\d+/iu.test(value);
  const genericRecheck = /(?:تأكد|تاكد|تأكدي|تاكدي).*(?:مرة\s+ثانية|مره\s+ثانيه|again)|(?:مرة\s+ثانية|مره\s+ثانيه|again)/iu.test(value);
  return asksForOutcome && (explicitFinancialReference || amountDeliveryQuestion || genericRecheck);
}

export function asksAboutPreviousTaskStatus(text: string): boolean {
  const value = text.normalize("NFKC").trim();
  return asksAboutActionOutcome(value)
    || /(?:سابق(?:ة|ات|ا)?|الماضي|الأيام الماضية|من قبل|تاريخ المهام|سجل المهام|فشل|فشلت|فاشل(?:ة|ون)?|إخفاق|تعثر|غير مكتمل|previous|prior|earlier|history|failed|failure|incomplete|retry|أعد\s+المحاولة|اعد\s+المحاولة|إعادة\s+المحاولة|اعادة\s+المحاولة|حاول\s+مرة\s+أخرى|استكمل|استكملي|تابع|تابعي|كمل)/iu.test(value);
}


/**
 * Detect an explicit continuation of a previously truncated payment-allocation
 * audit. The prior assistant message is only a routing hint; it is never evidence.
 * The continuation must execute a fresh read-only database audit in this request.
 */
export function isSarahPaymentAuditContinuation(
  text: string,
  history: readonly { role: string; text: string }[],
): boolean {
  const current = text.normalize("NFKC").trim();
  const continuation = /^(?:طيب\s*)?(?:كمل|كملي|اكمل|أكمل|تابع|تابعي|استكمل|استكملي|continue|go\s+on|carry\s+on)(?:\s+(?:التقرير|التدقيق|من\s+حيث\s+وقفنا))?[.!؟?\s]*$/iu;
  if (!continuation.test(current)) return false;

  const recentAssistant = history
    .filter((item) => item && item.role === "assistant" && typeof item.text === "string");
  const lastAssistant = recentAssistant[recentAssistant.length - 1];
  if (!lastAssistant) return false;
  {
    const prior = lastAssistant.text.normalize("NFKC");
    const auditContext = /(?:تدقيق\s+(?:توزيع\s+)?الدفعات|تدقيق\s+التوزيع|توزيع\s+الدفعات|payment[ -]allocation\s+audit|allocation\s+audit)/iu.test(prior);
    const truncated = /(?:تفاصيل.{0,50}(?:محدود|وصلنا|استكمال|متبقي|باقي|أكمل|اكمل)|(?:محدود|وصلنا|استكمال|متبقي|باقي).{0,50}تفاصيل|حد\s+التفاصيل|details?\s+(?:limit|truncated|remaining)|continue\s+(?:the\s+)?audit)/iu.test(prior);
    return auditContext && truncated;
  }
}

const financialMutationCapabilities = new Set([
  "record_and_approve_customer_payment",
  "approve_payment_submission",
  "adjust_customer_finances",
  "repair_customer_payment_allocations",
]);

/** The task journal stores capability/status labels only, never financial values. */
export function hasPriorFinancialMutationAttempt(
  rows: readonly Record<string, unknown>[],
): boolean {
  return rows.some((row) => Array.isArray(row.steps)
    && (row.steps as unknown[]).some((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return false;
      const step = item as Record<string, unknown>;
      return typeof step.capability === "string"
        && financialMutationCapabilities.has(step.capability);
    }));
}

type ClassifyOptions = {
  readOnly: boolean;
  successMode?: SarahSuccessMode;
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

/**
 * A model response is never a success signal.
 * Read capabilities succeed only when a non-null database result was returned.
 * Mutations require an explicit positive result from their database/device contract.
 */
export function classifySarahStepResult(value: unknown, options: ClassifyOptions): SarahStepStatus {
  if (value === undefined || value === null) return "unknown";
  const result = asRecord(value);

  if (result) {
    if (result.executed === false || result.retry_after_prerequisites === true) return "not_executed";
    if (result.requires_bin === true) return "waiting_confirmation";
    if (result.ok === false || result.success === false || typeof result.error === "string") return "failed";
    if (result.ok === true || result.success === true) return "succeeded";
    if (options.successMode === "exists_true" && result.exists === true
      && result.config && typeof result.config === "object" && !Array.isArray(result.config)) return "succeeded";
    if (options.readOnly) return "succeeded";
    return "unknown";
  }

  if (Array.isArray(value)) return options.readOnly ? "succeeded" : "unknown";
  if (typeof value === "boolean") {
    return value ? "succeeded" : "failed";
  }
  return "unknown";
}

export function deriveSarahTaskOutcome(statuses: readonly SarahStepStatus[]): SarahTaskOutcome {
  if (statuses.length === 0) return "no_action_required";
  if (statuses.includes("waiting_confirmation")) return "waiting";
  if (statuses.includes("pending")) return "in_progress";
  if (statuses.includes("unknown")) return "outcome_unknown";

  const succeeded = statuses.filter((status) => status === "succeeded").length;
  const failed = statuses.filter((status) => status === "failed").length;
  const notExecuted = statuses.filter((status) => status === "not_executed").length;

  if (succeeded === statuses.length) return "succeeded";
  if (succeeded > 0) return "partially_completed";
  if (failed > 0) return "failed";
  if (notExecuted > 0) return "not_executed";
  return "outcome_unknown";
}

export type SarahStepRecord = {
  stepId: string;
  capability: string;
  status: SarahStepStatus;
  reasonCode?: string;
  updatedAt: string;
};

export function upsertSarahStepRecord(
  existing: readonly SarahStepRecord[],
  next: SarahStepRecord,
): SarahStepRecord[] {
  if (!/^[0-9a-f-]{36}$/i.test(next.stepId)
    || !/^[a-z][a-z0-9_]{0,79}$/.test(next.capability)
    || !["succeeded", "failed", "not_executed", "waiting_confirmation", "pending", "unknown"].includes(next.status)) {
    return [...existing].slice(-100);
  }
  const reasonCode = next.reasonCode && /^[A-Z][A-Z0-9_]{0,79}$/.test(next.reasonCode)
    ? next.reasonCode
    : undefined;
  const record: SarahStepRecord = {
    stepId: next.stepId,
    capability: next.capability,
    status: next.status,
    ...(reasonCode ? { reasonCode } : {}),
    updatedAt: next.updatedAt,
  };
  return [...existing.filter((item) => item.stepId !== record.stepId), record].slice(-100);
}


/**
 * Persist a confirmed protected action into its original task without
 * completing the task. The executor resumes from the saved Gemini candidate
 * and skips this indexed result, so subsequent steps continue exactly once.
 */
export function buildSarahConfirmedContinuationState(
  currentState: Record<string, unknown>,
  pendingCallIndex: number,
  result: unknown,
  capabilityName: string,
  actionRequestId: string,
  confirmedAt: string,
  executedCapabilityNames: readonly string[],
  stepLedger: readonly SarahStepRecord[],
): Record<string, unknown> {
  const savedResults = asRecord(currentState.resultsByIndex) || {};
  const confirmedResults = Number.isInteger(pendingCallIndex) && pendingCallIndex >= 0
    ? { ...savedResults, [String(pendingCallIndex)]: result }
    : { ...savedResults };
  const existingActions = Array.isArray(currentState.confirmedActions)
    ? currentState.confirmedActions.filter((item) => item && typeof item === "object" && !Array.isArray(item))
    : [];
  const nextState = { ...currentState };
  delete nextState.pendingAction;
  delete nextState.pendingCallIndex;

  return {
    ...nextState,
    phase: "CONFIRMED_ACTION",
    resultsByIndex: confirmedResults,
    executedCapabilityNames: [...new Set(executedCapabilityNames)],
    confirmedActions: [...existingActions, {
      name: capabilityName,
      actionRequestId,
      outcome: capabilityName === "send_sms" ? "client_reported" : "rpc_confirmed",
      confirmedAt,
    }].slice(-100),
    stepLedger: [...stepLedger].slice(-100),
  };
}


/**
 * A customer record may be created only when the current user message
 * explicitly requests customer/account creation. A name mentioned while
 * requesting an order, payment, or lookup is never creation intent.
 */
export function hasExplicitCustomerCreationIntent(text: string): boolean {
  const normalized = text.normalize("NFKC").toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/[،؛,:.!؟?]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Customer creation is a high-impact identity mutation. A missing/fuzzy lookup,
  // an order request, or a customer-name mention must never authorize creation.
  // Require an imperative creation verb and an explicit customer/account target.
  const verb = "(?:اضف|اضيف|اضيفي|ضيف|ضيفي|ضيفلي|زيد|سجل|سجلي|انشئ|انشي|انشئي|اعمل|اعملي|سوي|سويلي)";
  const direct = new RegExp("(?:^| )(?:نعم\\s+|موافق\\s+)?" + verb + "\\s*(?:لي\\s*)?(?:عميل|زبون|زبائن|زباين)(?:\\s+(?:جديد|جديده))?(?: |$)", "u");
  const named = new RegExp("(?:^| )(?:نعم\\s+|موافق\\s+|بدي\\s+|اريد\\s+|لو\\s+سمحت\\s+)?" + verb + "\\s+.{1,64}\\s+(?:ك|بصفته|باعتباره)\\s*(?:عميل|زبون)(?:\\s+جديد)?(?: |$)", "u");
  const account = /(?:^| )(?:افتح|افتحي|اضيف|اضيفي|اعمل|اعملي|سوي|سويلي)\s+(?:لي\s+)?حساب\s+جديد(?:\s+(?:باسم|لعميل|لزبون)(?:\s+(?:اسمه|اسمها|اسم))?(?:\s+.{1,64})?)?(?: |$)/u;
  return direct.test(normalized) || named.test(normalized) || account.test(normalized);
}
