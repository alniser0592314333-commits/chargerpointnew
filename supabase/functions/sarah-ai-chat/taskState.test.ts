import { describe, expect, it } from "vitest";
import { classifySarahStepResult, deriveSarahTaskOutcome, upsertSarahStepRecord } from "./taskState";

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

  it("supports explicit legacy result contracts without weakening other mutations", () => {
    expect(classifySarahStepResult(true, { readOnly: false, successMode: "boolean_true" })).toBe("succeeded");
    expect(classifySarahStepResult({ configured: true }, { readOnly: false, successMode: "configured_true" })).toBe("succeeded");
    expect(classifySarahStepResult({ exists: true, config: { todayOpenTime: "08:00" } }, { readOnly: false, successMode: "exists_true" })).toBe("succeeded");
    expect(classifySarahStepResult({ configured: true }, { readOnly: false })).toBe("unknown");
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
