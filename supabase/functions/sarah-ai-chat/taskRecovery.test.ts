import { describe, expect, it } from "vitest";
import { canSafelyResumeSarahInterruptedTask } from "./taskRecovery";

describe("Sarah interrupted task recovery safety", () => {
  const readOnly = new Set(["lookup_customers", "get_customer_profile", "audit_customer_payment_allocations"]);
  const stepId = "71000000-0000-4000-8000-000000000001";

  it("allows continuation when no capability is in-flight", () => {
    expect(canSafelyResumeSarahInterruptedTask({
      currentCapability: null, requestedCalls: [], resultsByIndex: {}, readOnlyCapabilities: readOnly,
    })).toBe(true);
  });

  it("allows repeating read-only calls", () => {
    expect(canSafelyResumeSarahInterruptedTask({
      currentCapability: "lookup_customers",
      requestedCalls: [{ name: "lookup_customers" }],
      resultsByIndex: {},
      readOnlyCapabilities: readOnly,
    })).toBe(true);
  });

  it("allows only allowlisted mutations with a stable step ID and no saved result", () => {
    const base = {
      currentCapability: "create_order_with_items",
      requestedCalls: [{ name: "create_order_with_items", stepId }],
      resultsByIndex: {},
      readOnlyCapabilities: readOnly,
    };
    expect(canSafelyResumeSarahInterruptedTask(base)).toBe(true);
    expect(canSafelyResumeSarahInterruptedTask({ ...base, requestedCalls: [{ name: base.currentCapability }] })).toBe(false);
    expect(canSafelyResumeSarahInterruptedTask({ ...base, resultsByIndex: { "0": { ok: true } } })).toBe(false);
  });


  it("allows retrying the read-only payment audit that exposed the interruption bug", () => {
    expect(canSafelyResumeSarahInterruptedTask({
      currentCapability: "audit_customer_payment_allocations",
      requestedCalls: [{ name: "audit_customer_payment_allocations", stepId }],
      resultsByIndex: {},
      readOnlyCapabilities: readOnly,
    })).toBe(true);
  });

  it("refuses mutations without a known idempotency contract", () => {
    expect(canSafelyResumeSarahInterruptedTask({
      currentCapability: "suspend_admin",
      requestedCalls: [{ name: "suspend_admin", stepId }],
      resultsByIndex: {},
      readOnlyCapabilities: readOnly,
    })).toBe(false);
  });

  it("allows safely replaying a batch of per-customer idempotent order actions", () => {
    expect(canSafelyResumeSarahInterruptedTask({
      currentCapability: "create_orders_batch",
      requestedCalls: [{ name: "create_orders_batch", stepId }],
      resultsByIndex: {},
      readOnlyCapabilities: readOnly,
    })).toBe(true);
  });


  it("allows safely replaying idempotent existing-order item batches", () => {
    expect(canSafelyResumeSarahInterruptedTask({
      currentCapability: "add_order_items_batch",
      requestedCalls: [{ name: "add_order_items_batch", stepId }],
      resultsByIndex: {},
      readOnlyCapabilities: readOnly,
    })).toBe(true);
  });

});