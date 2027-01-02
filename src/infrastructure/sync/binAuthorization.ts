type BinRequiredOutboxItem = {
  commandId?: string;
  actorAdminId?: string;
  commandType: string;
  status?: string;
  payload?: unknown;
  lastError?: string;
  retryCount?: number;
};

/** Canonical and legacy payment command names accepted by the server dispatcher. */
export const isPaymentOutboxCommandType = (commandType: string): boolean =>
  commandType === 'CREATE_PAYMENT' || commandType === 'POST_PAYMENT';

type TransientBinCredential = { actorAdminId: string; bin: string; expiresAt: number };
const transientBinCredentials = new Map<string, TransientBinCredential>();

/** Keep a just-entered BIN in memory only; it is never written into IndexedDB. */
export function setTransientBinCredential(commandId: string, actorAdminId: string, bin: string, ttlMs = 2 * 60 * 1000): void {
  if (!commandId || !actorAdminId || !/^\d{4,}$/.test(bin)) {
    throw new Error('INVALID_TRANSIENT_BIN_CREDENTIAL');
  }
  const safeTtlMs = Number.isFinite(ttlMs) ? Math.max(60_000, Math.min(15 * 60 * 1000, ttlMs)) : 2 * 60 * 1000;
  transientBinCredentials.set(commandId, { actorAdminId, bin, expiresAt: Date.now() + safeTtlMs });
}

export function getTransientBinCredential(commandId: string, actorAdminId: string): string | null {
  const credential = transientBinCredentials.get(commandId);
  if (!credential) return null;
  if (credential.expiresAt <= Date.now()) {
    transientBinCredentials.delete(commandId);
    return null;
  }
  // A different account may inspect the same local command ID, but must not
  // consume or invalidate the owning account's still-live in-memory credential.
  if (credential.actorAdminId !== actorAdminId) return null;
  return credential.bin;
}

export function clearTransientBinCredential(commandId: string, actorAdminId: string): void {
  const credential = transientBinCredentials.get(commandId);
  if (credential?.actorAdminId === actorAdminId) transientBinCredentials.delete(commandId);
}

/**
 * A payment with any prior/uncertain attempt must not be replayed until server
 * proof is complete. History is supplied by callers that can read it; a missing
 * history value is treated as unknown, never as proof that no attempt occurred.
 */
export const isPaymentProofRequiredOutboxCommand = (
  item: BinRequiredOutboxItem,
  historyAttemptCount?: number | null
): boolean => {
  if (!isPaymentOutboxCommandType(item.commandType) || item.status === 'accepted' || item.status === 'syncing') return false;
  const error = String(item.lastError || '');
  if (/^PAYMENT_PROOF_REQUIRED:/i.test(error)) return true;
  if (/^PAYMENT_ABSENCE_VERIFIED:/i.test(error)) return false;
  if (item.status === 'rejected' || item.status === 'conflict') return true;
  if (item.status === 'pending' || item.status === 'blocked') {
    return Number(item.retryCount || 0) > 0 ||
      historyAttemptCount === undefined ||
      historyAttemptCount === null ||
      Number(historyAttemptCount) > 0;
  }
  return false;
};

/** A payment may leave the rejected state only after server absence proof and a fresh in-memory BIN. */
export const hasVerifiedPaymentRetryAuthorization = (item: BinRequiredOutboxItem): boolean =>
  isPaymentOutboxCommandType(item.commandType) &&
  /^PAYMENT_ABSENCE_VERIFIED:/i.test(String(item.lastError || '')) &&
  Boolean(item.commandId && item.actorAdminId && getTransientBinCredential(item.commandId, item.actorAdminId));

/** True when an outbox financial/security command must be authorized with a fresh BIN. */
export const isBinRequiredOutboxCommand = (item: BinRequiredOutboxItem): boolean => {
  const binCommands = new Set([
    'DELIVER_ORDER_ITEM',
    'CANCEL_ORDER',
    'CANCEL_ORDER_ITEM',
    'CREATE_CUSTOMER_CREDIT',
    'CREATE_PAYMENT',
    'POST_PAYMENT',
  ]);
  if (!binCommands.has(item.commandType)) return false;

  if (item.status === 'accepted' || item.status === 'syncing') return false;
  const payload = (item.payload || {}) as Record<string, unknown>;
  const error = String(item.lastError || '');
  if (isPaymentOutboxCommandType(item.commandType) && /^PAYMENT_PROOF_REQUIRED:/i.test(error)) return false;
  if (item.commandId && item.actorAdminId && getTransientBinCredential(item.commandId, item.actorAdminId)) return false;

  if (isPaymentOutboxCommandType(item.commandType)) {
    // Failed payments are never exposed for direct BIN retry until the repair
    // flow proves both the processed-command record and payment row are absent.
    if (item.status === 'rejected' || item.status === 'conflict') {
      return /^PAYMENT_ABSENCE_VERIFIED:/i.test(error);
    }
    return item.status === 'pending' || item.status === 'blocked' || !item.status;
  }

  // A command already rejected by the server as a conflict has consumed its
  // authorization attempt. Preserve the conflict for explicit reconciliation;
  // do not overwrite it with BIN_REQUIRED after the transient credential expires
  // or is intentionally cleared. If an administrator explicitly requeues it,
  // its new pending state is checked for a fresh BIN before transport.
  const serverConflict = item.status === 'conflict' ||
    /\b(?:VERSION_CONFLICT|IDEMPOTENCY_CONFLICT)\b/i.test(error) ||
    /^CONFLICT\s*:/i.test(error);
  if (serverConflict) return false;

  const persistedBin = String(payload.bin || '').trim();
  // A credential found in IndexedDB is legacy persisted secret material, not a
  // fresh authorization. Require the user to re-enter it into memory instead.
  if (persistedBin.length >= 4) return true;

  return (
    payload.requiresBinAuthorization === true ||
    payload.deferBinVerification === true ||
    error === 'BIN_REQUIRED' ||
    /BIN is required|Invalid BIN|BIN_INVALID/i.test(error) ||
    /Authorization required:\s*BIN/i.test(error)
  );
};


const AUTHORIZATION_SECRET_KEYS = [
  'bin', 'adminBin', 'admin_bin', 'BIN', 'ADMIN_BIN', 'AdminBin',
  'deferBinVerification', 'offlinePendingApproval', 'requiresBinAuthorization',
] as const;

/**
 * Remove credential material before persisting an in-flight/failed command while
 * retaining a non-secret marker that a fresh BIN is required after interruption.
 */
export function redactBinCredentialFromPayload(payload: unknown): Record<string, unknown> {
  const safePayload = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? { ...(payload as Record<string, unknown>) }
    : {};
  const requiresFreshBin = Boolean(
    safePayload.bin || safePayload.adminBin || safePayload.admin_bin || safePayload.BIN ||
    safePayload.ADMIN_BIN || safePayload.AdminBin || safePayload.deferBinVerification ||
    safePayload.requiresBinAuthorization
  );
  for (const key of ['bin', 'adminBin', 'admin_bin', 'BIN', 'ADMIN_BIN', 'AdminBin', 'deferBinVerification', 'offlinePendingApproval']) {
    delete safePayload[key];
  }
  if (requiresFreshBin) safePayload.requiresBinAuthorization = true;
  return safePayload;
}

/** Remove BIN credentials and local-only authorization markers after acceptance. */
export function redactAuthorizationSecretsFromPayload(payload: unknown): Record<string, unknown> {
  const safePayload = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? { ...(payload as Record<string, unknown>) }
    : {};
  for (const key of AUTHORIZATION_SECRET_KEYS) delete safePayload[key];
  return safePayload;
}
