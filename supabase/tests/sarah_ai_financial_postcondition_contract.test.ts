import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  "supabase/migrations/20261129013000_sarah_financial_postcondition_verification.sql",
  "utf8",
);
const functionBody = (name: string) => {
  const start = migration.indexOf(`CREATE OR REPLACE FUNCTION public.${name}`);
  if (start < 0) throw new Error(`Missing migration function: ${name}`);
  const next = migration.indexOf("CREATE OR REPLACE FUNCTION public.", start + 1);
  return migration.slice(start, next < 0 ? migration.indexOf("COMMIT;") : next);
};

describe("Sarah financial postcondition migration", () => {
  it("uses deterministic FIFO and excludes deleted or cancelled order items", () => {
    const canonical = functionBody("execute_canonical_sync_command_unlocked_internal");
    expect(canonical).toContain("AND o.deleted_at IS NULL");
    expect(canonical).toContain("AND oi.deleted_at IS NULL");
    expect(canonical).toContain("AND oi.operational_status <> 'CANCELLED'");
    expect(canonical).toContain("HAVING COALESCE(SUM(pa.allocated_amount_minor), 0) < oi.final_charge_snapshot_minor");
    expect(canonical).toContain("ORDER BY oi.created_at ASC, oi.id ASC");
    expect(canonical).not.toContain("AND oi.payment_status != 'PAID'");
  });

  it("rolls payment approval back unless amount, FIFO allocations, statuses, and balance reconcile", () => {
    const review = functionBody("review_qr_payment_submission");
    expect(review).toContain("v_expected_allocated_minor := LEAST(p_approved_amount_minor, v_due_before_minor)");
    expect(review).toContain("v_command_remainder_minor IS DISTINCT FROM v_unallocated_minor");
    expect(review).toContain("v_invalid_allocations > 0 OR v_overallocated_items > 0");
    expect(review).toContain("v_fifo_mismatches > 0");
    expect(review).toContain("ORDER BY created_at ASC, id ASC");
    expect(review).toContain("v_balance_after_minor IS DISTINCT FROM (v_balance_before_minor + p_approved_amount_minor)");
    expect(review).toContain("'allocation_verified', true");
    expect(review).toContain("'postcondition_verified', true");
  });

  it("routes financial mutations through the private canonical dispatcher", () => {
    const adjustment = functionBody("sarah_ai_adjust_customer_finances");
    expect(adjustment).toContain("execute_canonical_sync_command_unlocked_internal");
    expect(adjustment).not.toContain("public.execute_sync_command(");
    const review = functionBody("review_qr_payment_submission");
    expect(review).toContain("execute_canonical_sync_command_unlocked_internal");
    expect(review).not.toContain("public.execute_canonical_sync_command(");
    expect(migration).toContain(
      "REVOKE ALL ON FUNCTION public.execute_canonical_sync_command_unlocked_internal(uuid,text,jsonb,text,text,uuid)",
    );
  });

  it("verifies ledger identity and authoritative balance for add, use, and refund", () => {
    const adjustment = functionBody("sarah_ai_adjust_customer_finances");
    expect(adjustment).toContain("INSUFFICIENT_CUSTOMER_CREDIT");
    expect(adjustment).toContain("v_actual_event_type IS DISTINCT FROM v_expected_event_type");
    expect(adjustment).toContain("v_actual_event_amount IS DISTINCT FROM v_expected_event_amount");
    expect(adjustment).toContain("v_actual_customer_id IS DISTINCT FROM v_customer_id");
    expect(adjustment).toContain("calculate_customer_authoritative_balance");
    expect(adjustment).toContain("'postcondition_verified', true");
  });

  it("surfaces allocation verification through both Sarah payment wrappers", () => {
    expect(functionBody("sarah_ai_record_and_approve_payment")).toContain("'allocation_verified',v_review_result->'allocation_verified'");
    expect(functionBody("sarah_ai_review_payment_submission")).toContain("'allocation_verified',v_review_result->'allocation_verified'");
  });
});
