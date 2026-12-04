const FORBIDDEN_CHECKPOINT_KEYS = new Set([
  "bin",
  "pin",
  "password",
  "api_key",
  "apikey",
  "secret",
  "service_role_key",
  "supabase_service_role_key",
]);

export interface SanitizedSarahCheckpointState {
  state: Record<string, unknown>;
  removedSensitiveKeyCount: number;
}

/**
 * Remove sensitive values before persisting a durable task checkpoint.
 * PostgreSQL keeps its independent forbidden-key validator as a second guard.
 */
export const sanitizeSarahCheckpointState = (
  value: Record<string, unknown>,
): SanitizedSarahCheckpointState => {
  let removedSensitiveKeyCount = 0;

  const visit = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(visit);
    if (!input || typeof input !== "object") return input;

    const output: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(input as Record<string, unknown>)) {
      if (FORBIDDEN_CHECKPOINT_KEYS.has(key.toLowerCase())) {
        removedSensitiveKeyCount += 1;
        continue;
      }
      output[key] = visit(child);
    }
    return output;
  };

  return {
    state: visit(value) as Record<string, unknown>,
    removedSensitiveKeyCount,
  };
};

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

const asRows = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.map(asRecord) : [];

const finiteNumber = (value: unknown): number => {
  const number = typeof value === "number" ? value
    : typeof value === "string" && value.trim() ? Number(value)
    : 0;
  return Number.isFinite(number) ? number : 0;
};

const boundedText = (value: unknown, max: number): string =>
  typeof value === "string" && value.length <= max ? value.trim() : "";

/**
 * Compact payment-allocation audit output before it is placed in a durable
 * checkpoint or sent back to Gemini for another tool-selection turn.
 * Provider/database payloads are treated as untrusted and malformed rows are
 * converted to empty records rather than interrupting the task orchestrator.
 */
export const compactSarahPaymentAuditForCheckpoint = (
  value: Record<string, unknown>,
): Record<string, unknown> => {
  const customerScoped = boundedText(value.customer_filter, 24) === "ONE_CUSTOMER";
  const rowLimit = customerScoped ? 1 : 200;
  // Global audits need customer-level findings, not per-transaction payloads.
  // Keep detailed payment/order rows only for a single-customer investigation.
  const detailLimit = customerScoped ? 100 : 0;
  const sourceRows = asRows(value.customers);
  const financialHistory = asRecord(value.financial_history);
  const financialHistoryEntries = asRows(financialHistory.entries).slice(0, 20).map((entry) => ({
    entry_id: boundedText(entry.entry_id, 36),
    event_type: boundedText(entry.event_type, 48),
    amount_minor: finiteNumber(entry.amount_minor),
    order_id: boundedText(entry.order_id, 36),
    order_item_id: boundedText(entry.order_item_id, 36),
    created_at: boundedText(entry.created_at, 40),
  }));
  const financialHistoryLimit = Math.max(0, Math.min(20, finiteNumber(value.financial_history_limit)));
  const compactFinancialHistory = value.financial_history && typeof value.financial_history === "object"
    ? {
        ok: financialHistory.ok === true,
        customer_name: boundedText(financialHistory.customer_name, 80),
        customer_code: boundedText(financialHistory.customer_code, 4),
        entries: financialHistoryEntries,
        entry_count: finiteNumber(financialHistory.entry_count),
        limit: financialHistoryLimit || 20,
        limit_reached: financialHistoryLimit > 0 && finiteNumber(financialHistory.entry_count) >= financialHistoryLimit,
        ...(financialHistory.ok === false
          ? { error: boundedText(financialHistory.error, 80) || "FINANCIAL_HISTORY_UNAVAILABLE" }
          : {}),
      }
    : null;
  const rows = sourceRows.slice(0, rowLimit).map((row) => {
    const rawPayments = Array.isArray(row.unallocated_payments)
      ? row.unallocated_payments
      : Array.isArray(row.payments) ? row.payments : [];
    const rawItems = Array.isArray(row.due_items)
      ? row.due_items
      : Array.isArray(row.items) ? row.items : [];
    const rawAllocations = Array.isArray(row.allocations) ? row.allocations : [];
    const paymentHistory = rawPayments.map(asRecord)
      .filter((payment) => Object.keys(payment).length > 0)
      .map((payment) => ({
        payment_id: boundedText(payment.payment_id, 36),
        amount_minor: finiteNumber(payment.amount_minor),
        allocated_minor: finiteNumber(payment.allocated_minor),
        unallocated_minor: finiteNumber(payment.unallocated_minor),
        payment_method: boundedText(payment.payment_method, 40),
        created_at: boundedText(payment.created_at, 40),
      })).slice(0, detailLimit);
    const payments = paymentHistory.filter((payment) => payment.unallocated_minor > 0);
    const allItems = rawItems.map(asRecord)
      .filter((item) => Object.keys(item).length > 0)
      .map((rowItem) => ({
        item_id: boundedText(rowItem.item_id, 36),
        order_id: boundedText(rowItem.order_id, 36),
        order_number: finiteNumber(rowItem.order_number),
        item_name: boundedText(rowItem.item_name ?? rowItem.device_name_snapshot, 80),
        charge_minor: finiteNumber(rowItem.charge_minor ?? rowItem.final_charge_snapshot_minor),
        allocated_minor: finiteNumber(rowItem.allocated_minor),
        due_minor: finiteNumber(rowItem.due_minor),
        payment_status: boundedText(rowItem.payment_status, 24),
        financial_status: boundedText(rowItem.financial_status, 24),
        operational_status: boundedText(rowItem.operational_status, 24),
        created_at: boundedText(rowItem.created_at, 40),
        recognized_at: boundedText(rowItem.recognized_at, 40),
      }));
    const items = allItems.filter((item) => item.due_minor > 0).slice(0, detailLimit);
    const allocations = rawAllocations.map(asRecord)
      .filter((allocation) => Object.keys(allocation).length > 0)
      .map((allocation) => ({
        payment_id: boundedText(allocation.payment_id, 36),
        order_number: finiteNumber(allocation.order_number),
        item_name: boundedText(allocation.item_name, 80),
        allocated_amount_minor: finiteNumber(allocation.allocated_amount_minor),
        allocated_at: boundedText(allocation.allocated_at, 40),
      })).filter((item) => item.allocated_amount_minor > 0).slice(0, detailLimit);
    return {
      customer_name: boundedText(row.customer_name, 80),
      customer_code: boundedText(row.customer_code, 4),
      balance_minor: finiteNumber(row.balance_minor),
      payments_total_minor: finiteNumber(row.payments_total_minor),
      allocated_total_minor: finiteNumber(row.allocated_total_minor),
      unallocated_minor: finiteNumber(row.unallocated_minor),
      outstanding_items_minor: finiteNumber(row.outstanding_items_minor),
      safe_repair_minor: finiteNumber(row.safe_repair_minor),
      retained_credit_minor: finiteNumber(row.retained_credit_minor),
      allocation_integrity_errors: finiteNumber(row.allocation_integrity_errors),
      payment_status_mismatches: finiteNumber(row.payment_status_mismatches),
      classification: boundedText(row.classification, 40),
      details_available: row.details_available === true,
      details_scope: boundedText(row.details_scope, 64),
      details_truncated: row.details_truncated === true
        || rawPayments.length > detailLimit
        || rawItems.length > detailLimit
        || rawAllocations.length > detailLimit
        || sourceRows.length > rowLimit,
      payment_history: paymentHistory,
      all_order_items: customerScoped ? allItems.slice(0, detailLimit) : [],
      unallocated_payments: payments,
      due_items: items,
      allocations,
    };
  });
  return {
    ok: value.ok === true,
    customer_filter: boundedText(value.customer_filter, 24),
    customers_scanned: finiteNumber(value.customers_scanned),
    customers_with_findings: finiteNumber(value.customers_with_findings),
    safe_repair_customers: finiteNumber(value.safe_repair_customers),
    manual_review_customers: finiteNumber(value.manual_review_customers),
    credit_remainder_customers: finiteNumber(value.credit_remainder_customers),
    payment_status_mismatches: finiteNumber(value.payment_status_mismatches),
    unallocated_payments_minor: finiteNumber(value.unallocated_payments_minor),
    safely_repairable_minor: finiteNumber(value.safely_repairable_minor),
    retained_credit_minor: finiteNumber(value.retained_credit_minor),
    retained_credit_customers: finiteNumber(value.retained_credit_customers),
    findings_truncated: value.findings_truncated === true || sourceRows.length > rowLimit,
    customers: rows,
    ...(compactFinancialHistory ? { financial_history: compactFinancialHistory } : {}),
  };
};
