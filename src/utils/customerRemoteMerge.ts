import type { CustomerEntity } from '../domain/models';

type CustomerRemotePayload = Record<string, unknown>;

/** A patch without a cached base cannot create a valid customer read model. */
export const hasCanonicalCustomerName = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/**
 * Partial customer deltas may only be merged onto a usable canonical base.
 * A malformed cached row is not a valid base: only a full event carrying a
 * non-empty name may repair it. Otherwise the caller must reconcile by UUID
 * against the authoritative customer row before trusting this read model.
 */
const hasAnyField = (payload: CustomerRemotePayload, ...keys: string[]): boolean =>
  keys.some((key) => Object.prototype.hasOwnProperty.call(payload, key));

/** A new local row requires a complete server snapshot, not a name-only patch. */
export const shouldApplyCustomerRemoteDelta = (
  prior: CustomerEntity | undefined,
  payload: CustomerRemotePayload
): boolean => {
  const incomingName = payload.name;
  if (hasCanonicalCustomerName(prior?.name)) return true;
  // A malformed existing row can be repaired by a named patch because the
  // remaining fields can be retained. With no prior row, require the full
  // canonical fields so a partial UPDATE can never create an incomplete entity.
  if (prior) return hasCanonicalCustomerName(incomingName);
  return (
    hasCanonicalCustomerName(incomingName) &&
    typeof payload.id === 'string' &&
    hasAnyField(payload, 'phone') &&
    hasAnyField(payload, 'status') &&
    hasAnyField(payload, 'isActive', 'is_active') &&
    hasAnyField(payload, 'createdAt', 'created_at') &&
    hasAnyField(payload, 'updatedAt', 'updated_at')
  );
};

/**
 * Customer UPDATE change-log entries are patches, not full customer snapshots.
 * Merge only fields actually present so a protected-field update (for example,
 * chargerFeeExempt) cannot erase the customer's name or reset other profile data.
 */
export const mergeCustomerRemoteDelta = (
  prior: CustomerEntity | undefined,
  payload: CustomerRemotePayload,
  entityId: string,
  changeVersion?: number,
  changeTimestamp?: string
): CustomerEntity => {
  const has = (key: string, snakeKey?: string): boolean =>
    Object.prototype.hasOwnProperty.call(payload, key) ||
    (!!snakeKey && Object.prototype.hasOwnProperty.call(payload, snakeKey));
  const read = (key: string, snakeKey?: string): unknown =>
    payload[key] !== undefined ? payload[key] : snakeKey ? payload[snakeKey] : undefined;

  const phoneValue = read('phone');
  const notesValue = read('notes');
  const deletedAtValue = read('deletedAt', 'deleted_at');

  return {
    id: String(read('id') ?? prior?.id ?? entityId),
    // A malformed/partial patch must never blank a previously known customer name.
    // Only a non-empty incoming name is authoritative; otherwise retain the prior value.
    name: (() => {
      const incomingName = read('name');
      return typeof incomingName === 'string' && incomingName.trim()
        ? incomingName
        : prior?.name ?? '';
    })(),
    phone: has('phone') ? (phoneValue == null ? '' : String(phoneValue)) : (prior?.phone || ''),
    status: (read('status') ?? prior?.status) as CustomerEntity['status'],
    isActive: Boolean(read('isActive', 'is_active') ?? prior?.isActive ?? true),
    notes: has('notes') ? (notesValue == null ? undefined : String(notesValue)) : prior?.notes,
    debtLimitMinor: Number(read('debtLimitMinor', 'debt_limit_minor') ?? prior?.debtLimitMinor ?? 0),
    chargerFeeExempt: Boolean(read('chargerFeeExempt', 'charger_fee_exempt') ?? prior?.chargerFeeExempt ?? false),
    createdAt: String(read('createdAt', 'created_at') ?? prior?.createdAt ?? new Date().toISOString()),
    updatedAt: String(read('updatedAt', 'updated_at') ?? changeTimestamp ?? prior?.updatedAt ?? new Date().toISOString()),
    version: Number(changeVersion ?? read('version') ?? prior?.version ?? 1),
    deletedAt: deletedAtValue === undefined ? prior?.deletedAt : (deletedAtValue == null ? undefined : String(deletedAtValue)),
  };
};
