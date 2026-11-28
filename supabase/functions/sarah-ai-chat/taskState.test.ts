import { describe, expect, it } from "vitest";
import { classifySarahStepResult, deriveSarahTaskOutcome } from "./taskState";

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
