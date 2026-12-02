export type SarahInterruptedCall = {
  name?: unknown;
  stepId?: unknown;
};

const IDEMPOTENT_MUTATION_CAPABILITIES = new Set([
  "set_customer_active_status",
  "update_customer_profile",
  "update_customer_protected_settings",
  "create_device_type",
  "update_device_type",
  "retire_device_type",
  "create_customer",
  "record_and_approve_customer_payment",
  "approve_payment_submission",
  "reject_payment_submission",
  "adjust_customer_finances",
  "repair_customer_payment_allocations",
  "renumber_day_orders",
  "create_order_with_items",
  "create_orders_batch",
  "add_item_to_existing_order",
  "add_order_items_batch",
  "deliver_order_item",
  "cancel_order_item",
  "cancel_order",
  "create_customer_goal",
  "approve_goal_request",
  "reject_goal_request",
  "update_customer_goal",
  "cancel_customer_goal",
  "review_goal_cancellation",
]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An interrupted read can be repeated. A mutation can only be repeated when
 * its executor is backed by a stable database request ID. Unknown mutation
 * capabilities must be reconciled manually because their outcome may be
 * uncertain after a transport failure.
 */
export function canSafelyResumeSarahInterruptedTask(input: {
  currentCapability: string | null;
  requestedCalls: SarahInterruptedCall[];
  resultsByIndex: Record<string, unknown>;
  readOnlyCapabilities: ReadonlySet<string>;
}): boolean {
  const capability = input.currentCapability;
  if (!capability) return true;
  if (input.readOnlyCapabilities.has(capability)) return true;
  if (!IDEMPOTENT_MUTATION_CAPABILITIES.has(capability)) return false;

  const index = input.requestedCalls.findIndex((call, callIndex) =>
    call.name === capability
    && !Object.prototype.hasOwnProperty.call(input.resultsByIndex, String(callIndex))
  );
  if (index < 0) return false;
  const stepId = input.requestedCalls[index]?.stepId;
  return typeof stepId === "string" && UUID_PATTERN.test(stepId);
}
