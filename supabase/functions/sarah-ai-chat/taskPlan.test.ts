import { describe, expect, it } from "vitest";
import { buildSarahExecutionPlan, selectIndependentReadBatch, selectIndependentOrderCreationBatch, type SarahPlanPolicy } from "./taskPlan";

const id = (n: string) => `71000000-0000-4000-8000-${n.padStart(12, "0")}`;
const policy = (overrides: Partial<SarahPlanPolicy> = {}): SarahPlanPolicy => ({
  registeredCapabilityNames: new Set([
    "lookup_customers",
    "lookup_customer_accounts",
    "get_customer_orders",
    "get_device_catalog",
    "get_customer_financial_history",
    "audit_customer_payment_allocations",
    "create_order_with_items",
    "adjust_customer_finances",
    "repair_customer_payment_allocations",
    "deliver_order_item",
    "send_sms",
    "request_manual_sync",
  ]),
  enabledCapabilityNames: new Set([
    "lookup_customers",
    "lookup_customer_accounts",
    "get_customer_orders",
    "get_device_catalog",
    "get_customer_financial_history",
    "audit_customer_payment_allocations",
    "create_order_with_items",
    "adjust_customer_finances",
    "repair_customer_payment_allocations",
    "deliver_order_item",
    "send_sms",
    "request_manual_sync",
  ]),
  readOnlyCapabilityNames: new Set([
    "lookup_customers",
    "lookup_customer_accounts",
    "get_customer_orders",
    "get_device_catalog",
    "get_customer_financial_history",
    "audit_customer_payment_allocations",
  ]),
  readPrerequisites: {
    get_customer_orders: ["lookup_customers"],
    audit_customer_payment_allocations: [],
  },
  mutationPrerequisites: {
    create_order_with_items: ["lookup_customers", "get_device_catalog"],
    adjust_customer_finances: ["lookup_customers"],
    repair_customer_payment_allocations: ["audit_customer_payment_allocations"],
    deliver_order_item: ["lookup_customers", "get_customer_orders"],
    send_sms: [],
    request_manual_sync: [],
  },
  secureCapabilityNames: new Set(["adjust_customer_finances", "deliver_order_item"]),
  readExecutionOrder: [
    "lookup_customers",
    "lookup_customer_accounts",
    "get_customer_orders",
    "get_device_catalog",
    "get_customer_financial_history",
    "audit_customer_payment_allocations",
  ],
  verifiedPrerequisiteNames: new Set(),
  ...overrides,
});

describe("Sarah structured execution plans", () => {
  it("orders compound requests as reads first and links mutations to exact prerequisite steps", () => {
    const result = buildSarahExecutionPlan([
      { name: "create_order_with_items", args: {}, stepId: id("1") },
      { name: "get_device_catalog", args: {}, stepId: id("2") },
      { name: "lookup_customers", args: {}, stepId: id("3") },
    ], policy());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.intent).toBe("compound");
    expect(result.plan.shouldDeferMutations).toBe(true);
    expect(result.plan.executionOrder).toEqual([2, 1]);
    expect(result.plan.steps[0].dependsOnStepIds).toEqual([id("3"), id("2")]);
    expect(result.plan.steps[0].risk).toBe("standard_write");
  });

  it("does not execute a mutation while required reads are absent", () => {
    const result = buildSarahExecutionPlan([
      { name: "create_order_with_items", args: {}, stepId: id("4") },
    ], policy());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.executionOrder).toEqual([]);
    expect(result.plan.deferredMutationIndices).toEqual([0]);
    expect(result.plan.steps[0].missingPrerequisites).toEqual(["lookup_customers", "get_device_catalog"]);
  });

  it("allows a mutation only after its prerequisites are verified", () => {
    const result = buildSarahExecutionPlan([
      { name: "create_order_with_items", args: {}, stepId: id("5") },
    ], policy({ verifiedPrerequisiteNames: new Set(["lookup_customers", "get_device_catalog"]) }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.shouldDeferMutations).toBe(false);
    expect(result.plan.executionOrder).toEqual([0]);
    expect(result.plan.steps[0].missingPrerequisites).toEqual([]);
  });

  it("adds customer financial history as a dependency for refunds only", () => {
    const refund = buildSarahExecutionPlan([
      { name: "adjust_customer_finances", args: { action: "REFUND", customer_code: "A1B2" }, stepId: id("6") },
      { name: "lookup_customers", args: {}, stepId: id("7") },
      { name: "get_customer_financial_history", args: {}, stepId: id("8") },
    ], policy());
    expect(refund.ok).toBe(true);
    if (refund.ok) {
      expect(refund.plan.steps[0].requiredCapabilities).toEqual(["lookup_customers", "get_customer_financial_history"]);
      expect(refund.plan.steps[0].dependsOnStepIds).toEqual([id("7"), id("8")]);
    }

    const credit = buildSarahExecutionPlan([
      { name: "adjust_customer_finances", args: { action: "ADD_CREDIT", customer_code: "A1B2" }, stepId: id("9") },
    ], policy({ verifiedPrerequisiteNames: new Set(["lookup_customers"]) }));
    expect(credit.ok).toBe(true);
    if (credit.ok) expect(credit.plan.steps[0].requiredCapabilities).toEqual(["lookup_customers"]);
  });

  it("marks secure and external side effects explicitly", () => {
    const result = buildSarahExecutionPlan([
      { name: "deliver_order_item", args: {}, stepId: id("10") },
      { name: "send_sms", args: {}, stepId: id("11") },
      { name: "request_manual_sync", args: {}, stepId: id("12") },
    ], policy());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.steps.map((step) => step.risk)).toEqual([
      "secure_write",
      "external_side_effect",
      "external_side_effect",
    ]);
  });

  it("rejects unknown and permission-filtered capabilities before execution", () => {
    expect(buildSarahExecutionPlan([
      { name: "invented_capability", args: {}, stepId: id("13") },
    ], policy())).toEqual({ ok: false, reasonCode: "AI_TOOL_UNKNOWN" });

    expect(buildSarahExecutionPlan([
      { name: "send_sms", args: {}, stepId: id("14") },
    ], policy({ enabledCapabilityNames: new Set() }))).toEqual({
      ok: false,
      reasonCode: "AI_CAPABILITY_PERMISSION_REQUIRED",
    });
  });

  it("rejects duplicate stable step IDs to prevent ambiguous replay", () => {
    expect(buildSarahExecutionPlan([
      { name: "lookup_customers", args: { query: "test" }, stepId: id("15") },
      { name: "get_device_catalog", args: {}, stepId: id("15") },
    ], policy())).toEqual({ ok: false, reasonCode: "AI_TASK_PLAN_DUPLICATE_STEP" });
  });

  it("propagates blocked prerequisite reads to their dependent steps", () => {
    const result = buildSarahExecutionPlan([
      { name: "get_customer_orders", args: {}, stepId: id("21") },
      { name: "lookup_customers", args: {}, stepId: id("22") },
    ], policy({
      readPrerequisites: {
        get_customer_orders: ["lookup_customers"],
        lookup_customers: ["lookup_customer_accounts"],
      },
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.steps[0].missingPrerequisites).toEqual(["lookup_customers"]);
    expect(result.plan.steps[1].missingPrerequisites).toEqual(["lookup_customer_accounts"]);
    expect(result.plan.executionOrder).toEqual([]);
  });

  it("rejects cyclic prerequisite graphs before execution", () => {
    const result = buildSarahExecutionPlan([
      { name: "lookup_customers", args: {}, stepId: id("23") },
      { name: "get_customer_orders", args: {}, stepId: id("24") },
    ], policy({
      readPrerequisites: {
        lookup_customers: ["get_customer_orders"],
        get_customer_orders: ["lookup_customers"],
      },
    }));
    expect(result).toEqual({ ok: false, reasonCode: "CAPABILITY_PREREQUISITE_REGISTRY_INVALID" });
  });

  it("rejects a capability whose prerequisite registry points to an unknown tool", () => {
    const result = buildSarahExecutionPlan([
      { name: "create_order_with_items", args: {}, stepId: id("16") },
    ], policy({
      mutationPrerequisites: { create_order_with_items: ["missing_read_capability"] },
    }));
    expect(result).toEqual({ ok: false, reasonCode: "CAPABILITY_PREREQUISITE_REGISTRY_INVALID" });
  });

  it("runs independent reads in deterministic order and preserves mutation order", () => {
    const reads = buildSarahExecutionPlan([
      { name: "get_device_catalog", args: {}, stepId: id("17") },
      { name: "lookup_customers", args: {}, stepId: id("18") },
    ], policy());
    expect(reads.ok).toBe(true);
    if (reads.ok) expect(reads.plan.executionOrder).toEqual([1, 0]);

    const mutations = buildSarahExecutionPlan([
      { name: "send_sms", args: {}, stepId: id("19") },
      { name: "request_manual_sync", args: {}, stepId: id("20") },
    ], policy());
    expect(mutations.ok).toBe(true);
    if (mutations.ok) expect(mutations.plan.executionOrder).toEqual([0, 1]);
  });

  it("batches only independent prerequisite-free reads and caps concurrency at three", () => {
    const result = buildSarahExecutionPlan([
      { name: "lookup_customers", args: { query: "أحمد" }, stepId: id("30") },
      { name: "get_device_catalog", args: {}, stepId: id("31") },
      { name: "get_customer_financial_history", args: {}, stepId: id("33") },
      { name: "audit_customer_payment_allocations", args: {}, stepId: id("34") },
    ], policy());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(selectIndependentReadBatch(
      result.plan.executionOrder,
      result.plan.steps,
      policy().readOnlyCapabilityNames,
    )).toEqual([0, 1, 2]);
    expect(selectIndependentReadBatch(
      [0, 1, 2],
      result.plan.steps,
      policy().readOnlyCapabilityNames,
      2,
    )).toEqual([0, 1]);
  });

  it("skips dependent reads to batch later independent reads without crossing mutations", () => {
    const result = buildSarahExecutionPlan([
      { name: "get_customer_orders", args: {}, stepId: id("38") },
      { name: "lookup_customers", args: {}, stepId: id("39") },
      { name: "get_device_catalog", args: {}, stepId: id("40") },
      { name: "get_customer_financial_history", args: {}, stepId: id("41") },
    ], policy());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.executionOrder).toEqual([1, 0, 2, 3]);
    expect(selectIndependentReadBatch(
      result.plan.executionOrder,
      result.plan.steps,
      policy().readOnlyCapabilityNames,
    )).toEqual([1, 2, 3]);
  });

  it("never batches dependent reads or any mutation", () => {
    const result = buildSarahExecutionPlan([
      { name: "get_customer_orders", args: {}, stepId: id("35") },
      { name: "lookup_customers", args: {}, stepId: id("36") },
      { name: "create_order_with_items", args: {}, stepId: id("37") },
    ], policy());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(selectIndependentReadBatch(
      result.plan.executionOrder,
      result.plan.steps,
      policy().readOnlyCapabilityNames,
    )).toEqual([]);
  });

});


describe("Sarah safe batch order execution", () => {
  it("selects independent order creations for distinct resolved customers, capped at three", () => {
    const calls = [
      { name: "create_order_with_items", args: { customer_code: "A001" }, stepId: id("51") },
      { name: "create_order_with_items", args: { customer_code: "B002" }, stepId: id("52") },
      { name: "create_order_with_items", args: { customer_code: "C003" }, stepId: id("53") },
      { name: "create_order_with_items", args: { customer_code: "D004" }, stepId: id("54") },
    ];
    const result = buildSarahExecutionPlan(calls, policy({
      verifiedPrerequisiteNames: new Set(["lookup_customers", "get_device_catalog"]),
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(selectIndependentOrderCreationBatch(
      result.plan.executionOrder,
      result.plan.steps,
      calls,
      3,
    )).toEqual([0, 1, 2]);
  });

  it("keeps same-customer order writes sequential", () => {
    const calls = [
      { name: "create_order_with_items", args: { customer_code: "A001" }, stepId: id("55") },
      { name: "create_order_with_items", args: { customer_code: "A001" }, stepId: id("56") },
    ];
    const result = buildSarahExecutionPlan(calls, policy({
      verifiedPrerequisiteNames: new Set(["lookup_customers", "get_device_catalog"]),
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(selectIndependentOrderCreationBatch(
      result.plan.executionOrder,
      result.plan.steps,
      calls,
    )).toEqual([]);
  });

  it("never batches mixed mutations or unresolved customer prerequisites", () => {
    const calls = [
      { name: "create_order_with_items", args: { customer_code: "A001" }, stepId: id("57") },
      { name: "create_order_with_items", args: { customer_code: "B002" }, stepId: id("58") },
    ];
    const result = buildSarahExecutionPlan(calls, policy({
      verifiedPrerequisiteNames: new Set(["lookup_customers"]),
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(selectIndependentOrderCreationBatch(
      result.plan.executionOrder,
      result.plan.steps,
      calls,
    )).toEqual([]);
    const mixed = buildSarahExecutionPlan([
      ...calls,
      { name: "adjust_customer_finances", args: { action: "USE_CREDIT" }, stepId: id("59") },
    ], policy({
      verifiedPrerequisiteNames: new Set(["lookup_customers", "get_device_catalog"]),
    }));
    expect(mixed.ok).toBe(true);
    if (mixed.ok) {
      expect(selectIndependentOrderCreationBatch(
        mixed.plan.executionOrder,
        mixed.plan.steps,
        [...calls, { name: "adjust_customer_finances", args: { action: "USE_CREDIT" }, stepId: id("59") }],
      )).toEqual([]);
    }
  });
});
