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

const boundedText = (value: unknown, max: number): string =>
  typeof value === "string" && value.length <= max ? value.trim() : "";

/**
 * Compact payment-allocation audit output before it is placed in a durable
 * checkpoint or sent back to Gemini for another tool-selection turn.
 */
export const compactSarahPaymentAuditForCheckpoint = (
  value: Record<string, unknown>,
): Record<string, unknown> => {
  const customerScoped = boundedText(value.customer_filter, 24) === "ONE_CUSTOMER";
  const rowLimit = customerScoped ? 1 : 10;
  const detailLimit = customerScoped ? 100 : 3;
  const sourceRows = Array.isArray(value.customers) ? value.customers as Array<Record<string, unknown>> : [];
  const rows = sourceRows.slice(0, rowLimit).map((row) => {
    const rawPayments = Array.isArray(row.unallocated_payments)
      ? row.unallocated_payments
      : Array.isArray(row.payments) ? row.payments : [];
    const rawItems = Array.isArray(row.due_items)
      ? row.due_items
      : Array.isArray(row.items) ? row.items : [];
    const rawAllocations = Array.isArray(row.allocations) ? row.allocations : [];
    const paymentHistory = rawPayments.filter((item) => item && typeof item === "object" && !Array.isArray(item))
      .map((item) => {
        const payment = item as Record<string, unknown>;
        return {
          payment_id: boundedText(payment.payment_id, 36),
          amount_minor: Number(payment.amount_minor || 0),
          allocated_minor: Number(payment.allocated_minor || 0),
          unallocated_minor: Number(payment.unallocated_minor || 0),
          payment_method: boundedText(payment.payment_method, 40),
          created_at: boundedText(payment.created_at, 40),
        };
      }).slice(0, detailLimit);
    const payments = paymentHistory.filter((payment) => payment.unallocated_minor > 0);
    const items = rawItems.filter((item) => item && typeof item === "object" && !Array.isArray(item))
      .map((item) => {
        const rowItem = item as Record<string, unknown>;
        return {
          item_id: boundedText(rowItem.item_id, 36),
          order_id: boundedText(rowItem.order_id, 36),
          order_number: Number(rowItem.order_number || 0),
          item_name: boundedText(rowItem.item_name ?? rowItem.device_name_snapshot, 80),
          charge_minor: Number(rowItem.charge_minor ?? rowItem.final_charge_snapshot_minor ?? 0),
          allocated_minor: Number(rowItem.allocated_minor || 0),
          due_minor: Number(rowItem.due_minor || 0),
          payment_status: boundedText(rowItem.payment_status, 24),
          created_at: boundedText(rowItem.created_at, 40),
        };
      }).filter((item) => item.due_minor > 0).slice(0, detailLimit);
    const allocations = rawAllocations.filter((item) => item && typeof item === "object" && !Array.isArray(item))
      .map((item) => {
        const allocation = item as Record<string, unknown>;
        return {
          payment_id: boundedText(allocation.payment_id, 36),
          order_number: Number(allocation.order_number || 0),
          item_name: boundedText(allocation.item_name, 80),
          allocated_amount_minor: Number(allocation.allocated_amount_minor || 0),
          allocated_at: boundedText(allocation.allocated_at, 40),
        };
      }).filter((item) => item.allocated_amount_minor > 0).slice(0, detailLimit);
    return {
      customer_name: boundedText(row.customer_name, 80),
      customer_code: boundedText(row.customer_code, 4),
      balance_minor: Number(row.balance_minor || 0),
      payments_total_minor: Number(row.payments_total_minor || 0),
      allocated_total_minor: Number(row.allocated_total_minor || 0),
      unallocated_minor: Number(row.unallocated_minor || 0),
      outstanding_items_minor: Number(row.outstanding_items_minor || 0),
      safe_repair_minor: Number(row.safe_repair_minor || 0),
      retained_credit_minor: Number(row.retained_credit_minor || 0),
      allocation_integrity_errors: Number(row.allocation_integrity_errors || 0),
      payment_status_mismatches: Number(row.payment_status_mismatches || 0),
      classification: boundedText(row.classification, 40),
      details_available: row.details_available === true,
      details_scope: boundedText(row.details_scope, 64),
      details_truncated: row.details_truncated === true
        || rawPayments.length > detailLimit
        || rawItems.length > detailLimit
        || rawAllocations.length > detailLimit
        || sourceRows.length > rowLimit,
      payment_history: paymentHistory,
      unallocated_payments: payments,
      due_items: items,
      allocations,
    };
  });
  return {
    customer_filter: boundedText(value.customer_filter, 24),
    customers_scanned: Number(value.customers_scanned || 0),
    customers_with_findings: Number(value.customers_with_findings || 0),
    safe_repair_customers: Number(value.safe_repair_customers || 0),
    manual_review_customers: Number(value.manual_review_customers || 0),
    credit_remainder_customers: Number(value.credit_remainder_customers || 0),
    payment_status_mismatches: Number(value.payment_status_mismatches || 0),
    unallocated_payments_minor: Number(value.unallocated_payments_minor || 0),
    safely_repairable_minor: Number(value.safely_repairable_minor || 0),
    retained_credit_minor: Number(value.retained_credit_minor || 0),
    retained_credit_customers: Number(value.retained_credit_customers || 0),
    findings_truncated: value.findings_truncated === true || sourceRows.length > rowLimit,
    customers: rows,
  };
};
