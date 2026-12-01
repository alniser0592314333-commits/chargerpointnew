import { describe, expect, it } from "vitest";
import { compactSarahPaymentAuditForCheckpoint, sanitizeSarahCheckpointState } from "./checkpointState";

describe("Sarah durable checkpoint sanitization", () => {
  it("removes forbidden secrets recursively without changing ordinary task data", () => {
    const input = {
      phase: "EXECUTING_TOOLS",
      currentCandidate: {
        content: {
          parts: [{ functionCall: { name: "record_payment", args: { amount_minor: 1000, bin: "123456", pin: "1111", password: "hidden", secret: "hidden", service_role_key: "hidden", supabase_service_role_key: "hidden" } } }],
        },
      },
      resultsByIndex: {
        "0": { ok: true, customer_name: "Example", nested: { api_key: "do-not-store", count: 2 } },
      },
      provider: { apiKey: "also-do-not-store", model: "gemini-3.5-flash-lite" },
    };

    const result = sanitizeSarahCheckpointState(input);

    expect(result.removedSensitiveKeyCount).toBe(8);
    expect(result.state).toEqual({
      phase: "EXECUTING_TOOLS",
      currentCandidate: {
        content: {
          parts: [{ functionCall: { name: "record_payment", args: { amount_minor: 1000 } } }],
        },
      },
      resultsByIndex: {
        "0": { ok: true, customer_name: "Example", nested: { count: 2 } },
      },
      provider: { model: "gemini-3.5-flash-lite" },
    });
    expect(input.currentCandidate.content.parts[0].functionCall.args.bin).toBe("123456");
  });

  it("handles arrays, nulls and empty task state", () => {
    expect(sanitizeSarahCheckpointState({ steps: [null, { PIN: "secret", status: "done" }] })).toEqual({
      state: { steps: [null, { status: "done" }] },
      removedSensitiveKeyCount: 1,
    });
    expect(sanitizeSarahCheckpointState({})).toEqual({ state: {}, removedSensitiveKeyCount: 0 });
  });
});

describe("Sarah payment-audit checkpoint compaction", () => {
  const rowWithDetails = (count: number) => ({
    customer_name: "عميل تجريبي",
    customer_code: "7210",
    balance_minor: -1200,
    payments_total_minor: 5000,
    allocated_total_minor: 3800,
    unallocated_minor: 1200,
    outstanding_items_minor: 2400,
    classification: "AUTO_REPAIRABLE",
    details_available: true,
    details_scope: "FULL_CUSTOMER_HISTORY",
    payments: Array.from({ length: count }, (_, index) => ({
      payment_id: `payment-${index}`,
      amount_minor: 100,
      allocated_minor: 50,
      unallocated_minor: 50,
      payment_method: "CASH",
      created_at: "2026-12-01T10:00:00Z",
      reference: "large optional reference",
    })),
    items: Array.from({ length: count }, (_, index) => ({
      item_id: `item-${index}`,
      order_id: `order-${index}`,
      order_number: index + 1,
      item_name: "هاتف",
      charge_minor: 200,
      allocated_minor: 100,
      due_minor: 100,
      payment_status: "PARTIALLY_PAID",
    })),
    allocations: Array.from({ length: count }, (_, index) => ({
      payment_id: `payment-${index}`,
      order_number: index + 1,
      item_name: "هاتف",
      allocated_amount_minor: 50,
    })),
  });

  it("retains bounded full-customer details and explicitly marks truncated history", () => {
    const result = compactSarahPaymentAuditForCheckpoint({
      customer_filter: "ONE_CUSTOMER",
      customers_scanned: 1,
      customers: [rowWithDetails(500)],
    });
    const customer = (result.customers as Array<Record<string, unknown>>)[0];
    expect((customer.payment_history as unknown[])).toHaveLength(100);
    expect((customer.due_items as unknown[])).toHaveLength(100);
    expect((customer.allocations as unknown[])).toHaveLength(100);
    expect(customer.details_truncated).toBe(true);
    expect(JSON.stringify(result)).not.toContain("reference");
    expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBeLessThan(480_000);
  });

  it("keeps global scans to a small representative sample while preserving totals", () => {
    const result = compactSarahPaymentAuditForCheckpoint({
      customer_filter: "ALL_ACTIVE",
      customers_scanned: 1000,
      customers_with_findings: 100,
      customers: Array.from({ length: 100 }, () => rowWithDetails(100)),
    });
    expect((result.customers as unknown[])).toHaveLength(10);
    expect(result.customers_scanned).toBe(1000);
    expect(result.findings_truncated).toBe(true);
    const customer = (result.customers as Array<Record<string, unknown>>)[0];
    expect((customer.payment_history as unknown[])).toHaveLength(3);
    expect((customer.due_items as unknown[])).toHaveLength(3);
    expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBeLessThan(480_000);
  });
});


describe("Sarah payment-audit malformed input safety", () => {
  it("tolerates null, primitive, and malformed customer rows without throwing", () => {
    const input = {
      customer_filter: "ALL_ACTIVE",
      customers: [null, "bad-row", 42, { customer_name: "عميل", unallocated_payments: [null, 3, {}] }],
      customers_scanned: "not-a-number",
      safely_repairable_minor: Number.NaN,
    };
    expect(() => compactSarahPaymentAuditForCheckpoint(input)).not.toThrow();
    const compacted = compactSarahPaymentAuditForCheckpoint(input);
    expect((compacted.customers as unknown[])).toHaveLength(4);
    expect(compacted.customers_scanned).toBe(0);
    expect(compacted.safely_repairable_minor).toBe(0);
    expect((compacted.customers as Array<Record<string, unknown>>)[3]).toMatchObject({
      customer_name: "عميل",
      payment_history: [],
      unallocated_payments: [],
    });
  });

  it("keeps valid audit totals while bounding customer-specific detail", () => {
    const compacted = compactSarahPaymentAuditForCheckpoint({
      customer_filter: "ONE_CUSTOMER",
      customers_scanned: 1,
      safely_repairable_minor: 1250,
      customers: [{
        customer_name: "عميل",
        balance_minor: 500,
        unallocated_payments: Array.from({ length: 105 }, (_, index) => ({
          payment_id: String(index),
          unallocated_minor: 10,
          amount_minor: 10,
        })),
      }],
    });
    const customer = (compacted.customers as Array<Record<string, unknown>>)[0];
    expect(compacted.safely_repairable_minor).toBe(1250);
    expect((customer.payment_history as unknown[])).toHaveLength(100);
    expect(customer.details_truncated).toBe(true);
  });
});
