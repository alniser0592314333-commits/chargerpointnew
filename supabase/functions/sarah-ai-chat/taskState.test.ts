import { describe, expect, it } from "vitest";
import { buildSarahConfirmedContinuationState, classifySarahStepResult, deriveSarahTaskOutcome, upsertSarahStepRecord, asksAboutActionOutcome, asksAboutPreviousTaskStatus, isSarahPaymentAuditContinuation, hasPriorFinancialMutationAttempt, providerRetryDelayMs, hasExplicitCustomerCreationIntent, nextSarahRetryCount } from "./taskState";


describe("Sarah colloquial previous-task status detection", () => {
  it("recognizes short Arabic follow-ups asking whether a protected payment was recorded", () => {
    expect(asksAboutPreviousTaskStatus("سجلت الدفعة او لا")).toBe(true);
    expect(asksAboutPreviousTaskStatus("تاكدي مرة ثانية")).toBe(true);
    expect(asksAboutPreviousTaskStatus("قصدي تسجل بحساب العميل تجريب دفعة او لا")).toBe(true);
    expect(asksAboutPreviousTaskStatus("1 تاكد منو وصلو 10 او لا")).toBe(true);
  });

  it("separates outcome questions from generic retry/history requests", () => {
    expect(asksAboutActionOutcome("هل انضاف الرصيد؟")).toBe(true);
    expect(asksAboutActionOutcome("فشلت الدفعة؟")).toBe(true);
    expect(asksAboutActionOutcome("هل سجلت الطلب؟")).toBe(false);
    expect(asksAboutActionOutcome("ابعتلي الرسالة مرة ثانية")).toBe(false);
    expect(asksAboutActionOutcome("1 تاكد منو وصلو 10 او لا")).toBe(true);
    expect(asksAboutActionOutcome("أعد المحاولة")).toBe(false);
    expect(asksAboutPreviousTaskStatus("أعد المحاولة")).toBe(true);
  });

  it("requires a prior financial mutation attempt before enabling the outcome-read guard", () => {
    expect(hasPriorFinancialMutationAttempt([{
      steps: [{ capability: "record_and_approve_customer_payment", status: "succeeded" }],
    }])).toBe(true);
    expect(hasPriorFinancialMutationAttempt([{
      steps: [{ capability: "record_and_approve_customer_payment", status: "failed" }],
    }])).toBe(true);
    expect(hasPriorFinancialMutationAttempt([{
      steps: [{ capability: "record_and_approve_customer_payment", status: "not_executed" }],
    }])).toBe(true);
    expect(hasPriorFinancialMutationAttempt([{
      steps: [{ capability: "list_pending_payments", status: "succeeded" }],
    }])).toBe(false);
  });

  it("does not classify a new payment request as a historical status question", () => {
    expect(asksAboutPreviousTaskStatus("سجلي دفعة جديدة لتجريب 10 شيكل")).toBe(false);
    expect(asksAboutPreviousTaskStatus("اعرضلي المدفوعات المعلقة")).toBe(false);
  });
});


describe("Sarah payment-allocation audit continuation guard", () => {
  it("recognizes a short continuation only after an explicitly truncated audit report", () => {
    expect(isSarahPaymentAuditContinuation("كملي", [
      { role: "assistant", text: "تقرير تدقيق التوزيع: تم فحص العملاء، لكن تفاصيل بقية الدفعات محدودة ونحتاج استكمال التدقيق." },
    ])).toBe(true);
    expect(isSarahPaymentAuditContinuation("طيب كمل التقرير", [
      { role: "assistant", text: "Payment-allocation audit details were truncated; continue the audit." },
    ])).toBe(true);
  });

  it("does not route generic continuation or an untruncated audit conversation into a financial scan", () => {
    expect(isSarahPaymentAuditContinuation("كمل", [
      { role: "assistant", text: "تم إنشاء الطلب بنجاح." },
    ])).toBe(false);
    expect(isSarahPaymentAuditContinuation("كمل", [
      { role: "assistant", text: "تقرير تدقيق توزيع الدفعات مكتمل." },
    ])).toBe(false);
    expect(isSarahPaymentAuditContinuation("اعرض تقرير تدقيق التوزيع", [
      { role: "assistant", text: "تفاصيل التدقيق محدودة." },
    ])).toBe(false);
    expect(isSarahPaymentAuditContinuation("كمل", [
      { role: "assistant", text: "تقرير تدقيق التوزيع: التفاصيل محدودة." },
      { role: "assistant", text: "تمام، ما المطلوب الآن؟" },
    ])).toBe(false);
  });
});

describe("Sarah provider retry backoff", () => {
  it("uses bounded exponential delays for retryable provider failures", () => {
    expect(providerRetryDelayMs(1)).toBe(900);
    expect(providerRetryDelayMs(2)).toBe(1800);
    expect(providerRetryDelayMs(3)).toBe(3600);
    expect(providerRetryDelayMs(4)).toBe(5000);
    expect(providerRetryDelayMs(0)).toBe(900);
    expect(providerRetryDelayMs(1000)).toBe(5000);
  });

  it("keeps retryable task interruptions pending without a retry-count cutoff", () => {
    expect(nextSarahRetryCount(0)).toBe(1);
    expect(nextSarahRetryCount(3)).toBe(4);
    expect(nextSarahRetryCount(1000)).toBe(1001);
    expect(nextSarahRetryCount("invalid")).toBe(1);
    expect(nextSarahRetryCount(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe("Sarah step outcome classifier", () => {
  it("accepts empty arrays as successful read results", () => {
    expect(classifySarahStepResult([], { readOnly: true })).toBe("succeeded");
  });

  it("requires explicit success for mutations", () => {
    expect(classifySarahStepResult({ order_id: "order-1" }, { readOnly: false })).toBe("unknown");
    expect(classifySarahStepResult({ ok: true, order_id: "order-1" }, { readOnly: false })).toBe("succeeded");
  });

  it("treats an error field as failure even when ok/success flags are absent", () => {
    expect(classifySarahStepResult({ error: "PAYMENT_REJECTED" }, { readOnly: false })).toBe("failed");
  });

  it("distinguishes deferred work and secure confirmation from success", () => {
    expect(classifySarahStepResult({ executed: false, retry_after_prerequisites: true }, { readOnly: false })).toBe("not_executed");
    expect(classifySarahStepResult({ requires_bin: true, status: "AWAITING_BIN" }, { readOnly: false })).toBe("waiting_confirmation");
  });

  it("supports the audited nonstandard business-hours result contract", () => {
    expect(classifySarahStepResult({ exists: true, config: { todayOpenTime: "08:00" } }, { readOnly: false, successMode: "exists_true" })).toBe("succeeded");
    expect(classifySarahStepResult({ exists: true, config: { todayOpenTime: "08:00" } }, { readOnly: false })).toBe("unknown");
  });

  it("does not treat missing results as success", () => {
    expect(classifySarahStepResult(undefined, { readOnly: true })).toBe("unknown");
    expect(classifySarahStepResult(null, { readOnly: false })).toBe("unknown");
  });
});

describe("Sarah task outcome aggregation", () => {
  it("distinguishes a completed task with partial business success", () => {
    expect(deriveSarahTaskOutcome(["succeeded", "failed"])).toBe("partially_completed");
  });

  it("does not declare a task successful while a step outcome is unknown", () => {
    expect(deriveSarahTaskOutcome(["succeeded", "unknown"])).toBe("outcome_unknown");
  });

  it("does not declare a task complete while steps are pending or awaiting approval", () => {
    expect(deriveSarahTaskOutcome(["succeeded", "pending"])).toBe("in_progress");
    expect(deriveSarahTaskOutcome(["succeeded", "waiting_confirmation"])).toBe("waiting");
  });

  it("distinguishes read-only conversation from a successful action plan", () => {
    expect(deriveSarahTaskOutcome([])).toBe("no_action_required");
    expect(deriveSarahTaskOutcome(["succeeded", "succeeded"])).toBe("succeeded");
  });
});

describe("Sarah durable step ledger", () => {
  it("upserts by stable step ID without retaining tool arguments or results", () => {
    const first = upsertSarahStepRecord([], {
      stepId: "71000000-0000-4000-8000-000000000001",
      capability: "record_and_approve_customer_payment",
      status: "pending",
      updatedAt: "2026-11-29T00:00:00.000Z",
    });
    const second = upsertSarahStepRecord(first, {
      stepId: "71000000-0000-4000-8000-000000000001",
      capability: "record_and_approve_customer_payment",
      status: "succeeded",
      updatedAt: "2026-11-29T00:00:01.000Z",
    });

    expect(second).toHaveLength(1);
    expect(second[0].status).toBe("succeeded");
    expect(JSON.stringify(second)).not.toContain("amount");
    expect(JSON.stringify(second)).not.toContain("customer_name");
  });

  it("rejects malformed step identifiers, capability names, and reason codes", () => {
    const result = upsertSarahStepRecord([], {
      stepId: "not-a-uuid",
      capability: "SELECT * FROM customers",
      status: "unknown",
      reasonCode: "raw database exception",
      updatedAt: "2026-11-29T00:00:00.000Z",
    });

    expect(result).toEqual([]);
  });

  it("caps the durable ledger to the most recent 100 steps", () => {
    const entries = Array.from({ length: 105 }, (_, index) => ({
      stepId: `71000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      capability: "lookup_customers",
      status: "succeeded" as const,
      updatedAt: "2026-11-29T00:00:00.000Z",
    }));
    const result = upsertSarahStepRecord(entries, {
      stepId: "71000000-0000-4000-8000-000000000999",
      capability: "lookup_customers",
      status: "succeeded",
      updatedAt: "2026-11-29T00:00:01.000Z",
    });

    expect(result).toHaveLength(100);
  });
});


describe("Sarah secure confirmation continuation", () => {
  it("stores the confirmed step and preserves the saved plan for remaining steps", () => {
    const savedCandidate = {
      content: {
        parts: [
          { functionCall: { name: "record_and_approve_customer_payment", args: { amount_minor: 2000 } } },
          { functionCall: { name: "create_order_with_items", args: { customer_code: "7210" } } },
        ],
      },
    };
    const currentState = {
      phase: "WAITING_CONFIRMATION",
      currentCandidate: savedCandidate,
      currentContentsTail: [{ role: "model", parts: [{ text: "saved context" }] }],
      requestedCalls: [
        { name: "record_and_approve_customer_payment", stepId: "71000000-0000-4000-8000-000000000001" },
        { name: "create_order_with_items", stepId: "71000000-0000-4000-8000-000000000002" },
      ],
      resultsByIndex: { "0": { ok: true, customer_name: "Example" } },
      pendingAction: { token: "secret-token" },
      pendingCallIndex: 0,
      confirmedActions: [],
    };

    const next = buildSarahConfirmedContinuationState(
      currentState,
      0,
      { ok: true, payment_id: "payment-1" },
      "record_and_approve_customer_payment",
      "71000000-0000-4000-8000-000000000001",
      "2026-11-29T12:00:00.000Z",
      ["lookup_customers", "record_and_approve_customer_payment"],
      [{
        stepId: "71000000-0000-4000-8000-000000000001",
        capability: "record_and_approve_customer_payment",
        status: "succeeded",
        updatedAt: "2026-11-29T12:00:00.000Z",
      }],
    );

    expect(next.phase).toBe("CONFIRMED_ACTION");
    expect(next.currentCandidate).toBe(savedCandidate);
    expect(next.currentContentsTail).toEqual(currentState.currentContentsTail);
    expect(next.resultsByIndex).toEqual({ "0": { ok: true, payment_id: "payment-1" } });
    expect(next.pendingAction).toBeUndefined();
    expect(next.pendingCallIndex).toBeUndefined();
    expect(next.confirmedActions).toHaveLength(1);
    expect(next.executedCapabilityNames).toContain("record_and_approve_customer_payment");
    expect(next).not.toHaveProperty("answer");
    expect(next).not.toHaveProperty("completedAt");
  });

  it("preserves prior results and does not invent an index when the index is invalid", () => {
    const next = buildSarahConfirmedContinuationState(
      { phase: "WAITING_CONFIRMATION", resultsByIndex: { "1": { ok: true } }, confirmedActions: [] },
      -1,
      { ok: true },
      "deliver_order_item",
      "71000000-0000-4000-8000-000000000003",
      "2026-11-29T12:00:00.000Z",
      ["deliver_order_item"],
      [],
    );

    expect(next.resultsByIndex).toEqual({ "1": { ok: true } });
    expect(next.phase).toBe("CONFIRMED_ACTION");
  });
});



describe("Sarah explicit customer creation intent", () => {
  it("accepts clear Arabic requests to create a customer", () => {
    expect(hasExplicitCustomerCreationIntent("أضف عميل جديد باسم إبراهيم الدعور")).toBe(true);
    expect(hasExplicitCustomerCreationIntent("ضيفلي زبون جديد اسمه إبراهيم")).toBe(true);
    expect(hasExplicitCustomerCreationIntent("بدي أضيف إبراهيم الدعور كعميل جديد")).toBe(true);
    expect(hasExplicitCustomerCreationIntent("افتح حساب جديد لزبون اسمه إبراهيم")).toBe(true);
    expect(hasExplicitCustomerCreationIntent("أريد إضافة عميل جديد")).toBe(false);
    expect(hasExplicitCustomerCreationIntent("أضيفي حساب جديد باسم ختام أبو سلامة")).toBe(true);
    expect(hasExplicitCustomerCreationIntent("نعم، أنشئي عميل جديد باسم ختام أبو سلامة")).toBe(true);
    expect(hasExplicitCustomerCreationIntent("سوي زبون جديد اسمه أحمد")).toBe(true);
  });

  it("does not infer creation from a customer name or another operation", () => {
    expect(hasExplicitCustomerCreationIntent("سجل طلب لإبراهيم الدعور")).toBe(false);
    expect(hasExplicitCustomerCreationIntent("أضف طلب للعميل إبراهيم")).toBe(false);
    expect(hasExplicitCustomerCreationIntent("ابحث عن الزبون إبراهيم")).toBe(false);
    expect(hasExplicitCustomerCreationIntent("إبراهيم الدعور")).toBe(false);
    expect(hasExplicitCustomerCreationIntent("سجل دفعة لإبراهيم")).toBe(false);
    expect(hasExplicitCustomerCreationIntent("أضيفي طلباً لعميل اسمه ختام")).toBe(false);
    expect(hasExplicitCustomerCreationIntent("ابحث عن ختام، وإذا ما لقيتيها اعملي حساب")).toBe(false);
    expect(hasExplicitCustomerCreationIntent("ختام أبو سلامة")).toBe(false);
    expect(hasExplicitCustomerCreationIntent("هل تريد إضافة عميل جديد؟")).toBe(false);
  });
});
