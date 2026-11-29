import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

describe("Deep operational order cleanup security and accounting contract", () => {
  const migration = readFileSync(
    "supabase/migrations/20261129200000_deep_operational_order_cleanup.sql",
    "utf8",
  );
  const page = readFileSync("src/components/pages/DeepOrderCleanupPage.tsx", "utf8");
  const app = readFileSync("src/App.tsx", "utf8");
  const settings = readFileSync("src/components/pages/SettingsPage.tsx", "utf8");
  const store = readFileSync("src/components/pages/dayOrdersStore.ts", "utf8");

  it("exposes cleanup only to Super Admin in both navigation and route guards", () => {
    expect(settings).toContain('activeSettingsSection === "orders" && isSuperAdmin');
    expect(app).toContain("case '/app/settings/deep-cleanup'");
    expect(app).toContain("return <DeepOrderCleanupPage");
    expect(migration).toContain("IF upper(replace(trim(coalesce(v_role,'')), ' ', '_')) <> 'SUPER_ADMIN'");
  });

  it("requires and consumes a fresh session-bound BIN proof in the execution transaction", () => {
    expect(page).toContain('"verify_admin_bin_with_attempt_tracking"');
    expect(page).toContain("p_bin:enteredBin");
    expect(page).toContain('"admin_execute_order_cleanup"');
    expect(migration).toContain("proof.auth_session_id=v_session_id");
    expect(migration).toContain("proof.auth_user_id=auth.uid()");
    expect(migration).toContain("proof.consumed_at IS NULL");
    expect(migration).toContain("SET consumed_at=now()");
    expect(migration).not.toMatch(/p_bin\s+text/i);
  });

  it("preserves ledger and payment rows while writing linked charge and goal reversals", () => {
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS public.order_cleanup_archive");
    expect(migration).toContain("'REVERSAL',v_charge.remaining_minor");
    expect(migration).toContain("v_charge.id");
    expect(migration).toContain("'GOAL_BONUS_REVERSED_BY_ORDER_CLEANUP'");
    expect(migration).toContain("evaluate_customer_active_goal_internal");
    expect(migration).toContain("'bonus_to_be_awarded_minor'");
    expect(migration).toContain("'net_balance_adjustment_minor'");
    expect(migration).toContain("DELETE FROM public.payment_allocations");
    expect(migration).not.toMatch(/DELETE\s+FROM\s+public\.payments/i);
    expect(migration).toContain("'payments_preserved',true");
  });

  it("physically deletes selected operational rows and keeps sync tombstones", () => {
    expect(migration).toContain("DELETE FROM public.order_items WHERE id=ANY(v_item_ids)");
    expect(migration).toContain("DELETE FROM public.orders WHERE id=ANY(v_order_ids)");
    expect(migration).toContain("DROP CONSTRAINT IF EXISTS financial_ledger_order_id_fkey");
    expect(migration).toContain("DROP CONSTRAINT IF EXISTS financial_ledger_order_item_id_fkey");
    expect(migration).toContain("trg_change_capture");
    expect(store).toContain("} else if (entityType === 'order_items' || entityType === 'orderItems') {");
    expect(store).toContain("localDb.removeWithTx(tx as any, 'orderItems', change.entityId)");
  });

  it("keeps BIN out of chat and uses stable operation ids for safe retries", () => {
    expect(page).toContain("setBin(\"\")");
    expect(page).toContain("pendingOperationId||globalThis.crypto?.randomUUID?.()");
    expect(page).toContain("p_operation_id:operationId");
    expect(migration).toContain("preview_hash=p_preview_hash");
    expect(migration).toContain("'idempotent_replay',true");
    expect(page).not.toMatch(/console\.(log|info|warn|error).*bin/i);
    expect(page).not.toContain("localStorage");
  });
});
