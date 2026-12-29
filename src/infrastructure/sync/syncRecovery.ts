import { localDb, OutboxRecord, SyncHistoryRecord } from '../localDb/localDb';
import { isRetryableOutboxError, syncEventEmitter } from './syncEngine';
import { globalSyncBridge } from './syncBridge';
import { rpcVerifyProcessedPaymentForSyncRecovery, VerifyProcessedPaymentRecoveryResult } from '../../services/supabase/client';
import { authService } from '../../services/auth/authService';
import { isPaymentOutboxCommandType } from './binAuthorization';

/**
 * Shared missing-business-day classifier used by both sync screens and the
 * selected-day repair workspace. Keep this in one place so their day groups
 * cannot drift when dependency errors evolve.
 */
export function isMissingBusinessDayRecoveryItem(
  command: OutboxRecord,
  history?: Pick<SyncHistoryRecord, 'errorMessage' | 'errorClass'> | null,
): boolean {
  if (!['CREATE_ORDER', 'ADD_ORDER_ITEM'].includes(command.commandType)) return false;
  if (command.status === 'accepted' || command.status === 'syncing') return false;
  const error = [command.lastError, history?.errorMessage, history?.errorClass].map(value => String(value || '')).join(' ').trim();
  const payload = command.payload && typeof command.payload === 'object' && !Array.isArray(command.payload)
    ? command.payload as Record<string, unknown>
    : {};
  const dayId = String(payload.dayId || payload.day_id || payload.businessDayId || payload.business_day_id || '');
  const explicitMissingDay = /^MISSING_BUSINESS_DAY(?::|$)/i.test(error) ||
    /business day not found(?:\s+or\s+closed)?|orders_day_id_fkey|business_days.*day_id|foreign key.*day_id|missing business day/i.test(error);
  const blockedDependencyNamesDay = command.commandType === 'CREATE_ORDER' &&
    command.status === 'blocked' &&
    Boolean(dayId) &&
    error.includes(dayId) &&
    /waiting for dependencies/i.test(error);
  return explicitMissingDay || blockedDependencyNamesDay;
}

export function isIsoBusinessDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function isCanonicalPaymentLedgerRow(
  row: Record<string, unknown>,
  paymentId: string,
  customerId: string,
  amountMinor: number,
  activeAdminId: string
): boolean {
  return Boolean(
    activeAdminId &&
    row.eventType === 'PAYMENT' &&
    row.referenceId === paymentId &&
    row.customerId === customerId &&
    Number(row.amountMinor) === amountMinor &&
    row.actorAdminId === activeAdminId
  );
}


export interface CustomerCreateRecoveryRow {
  id?: unknown;
  phone?: unknown;
  status?: unknown;
}

export type CustomerCreateRecoveryAssessment =
  | { safeToRetry: true }
  | { safeToRetry: false; reason: 'ACCOUNT_MISMATCH' | 'NOT_A_RETRYABLE_CUSTOMER_CREATE' | 'CUSTOMER_ID_MISSING' | 'CUSTOMER_PHONE_MISSING' | 'CUSTOMER_ID_ALREADY_EXISTS' | 'CUSTOMER_PHONE_MATCH_REQUIRES_REVIEW'; matchedCustomerIds?: string[] };

/**
 * Normalize only unambiguous Palestinian mobile formats for duplicate screening.
 * This is a safety preflight, not a customer-identity merge rule.
 */
export function normalizeCustomerPhoneForRecovery(value: unknown): string {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.startsWith('00970')) digits = digits.slice(5);
  else if (digits.startsWith('970')) digits = digits.slice(3);
  if (digits.length === 9 && digits.startsWith('5')) digits = '0' + digits;
  return digits;
}

/**
 * A failed CREATE_CUSTOMER may be replayed only when the authoritative customer
 * snapshot proves both its entity ID and normalized phone are absent. Existing
 * matches are never auto-merged because shared phone numbers are legitimate.
 */
export function assessCustomerCreateRecovery(
  command: OutboxRecord,
  remoteCustomers: CustomerCreateRecoveryRow[],
  activeAdminId: string
): CustomerCreateRecoveryAssessment {
  if (!activeAdminId || command.actorAdminId !== activeAdminId) {
    return { safeToRetry: false, reason: 'ACCOUNT_MISMATCH' };
  }
  if (
    command.commandType !== 'CREATE_CUSTOMER' ||
    command.status !== 'rejected' ||
    !isRetryableOutboxError(command.lastError)
  ) {
    return { safeToRetry: false, reason: 'NOT_A_RETRYABLE_CUSTOMER_CREATE' };
  }

  const payload = command.payload && typeof command.payload === 'object' && !Array.isArray(command.payload)
    ? command.payload as Record<string, unknown>
    : {};
  const customerId = String(payload.id ?? command.aggregateId ?? '').trim();
  if (!customerId) return { safeToRetry: false, reason: 'CUSTOMER_ID_MISSING' };

  const phone = normalizeCustomerPhoneForRecovery(payload.phone);
  if (!phone) return { safeToRetry: false, reason: 'CUSTOMER_PHONE_MISSING' };

  const sameId = remoteCustomers.find(row => String(row.id ?? '') === customerId);
  if (sameId) {
    return { safeToRetry: false, reason: 'CUSTOMER_ID_ALREADY_EXISTS', matchedCustomerIds: [customerId] };
  }

  const phoneMatches = remoteCustomers
    .filter(row => String(row.status ?? 'ACTIVE').toUpperCase() !== 'DELETED')
    .filter(row => normalizeCustomerPhoneForRecovery(row.phone) === phone)
    .map(row => String(row.id ?? '').trim())
    .filter(Boolean);
  if (phoneMatches.length > 0) {
    return {
      safeToRetry: false,
      reason: 'CUSTOMER_PHONE_MATCH_REQUIRES_REVIEW',
      matchedCustomerIds: phoneMatches,
    };
  }

  return { safeToRetry: true };
}

export interface AppliedPaymentEvidence {
  valid: boolean;
  reason?: string;
}

/** Every failed payment must be checked against the server before any retry. */
export function isPaymentReconciliationCandidate(
  command: OutboxRecord,
  historyAttemptCount?: number | null
): boolean {
  if (/PAYMENT_PROOF_REQUIRED:.*PAYMENT_REMOVED_WITH_DELETED_CUSTOMER/i.test(String(command.lastError || ''))) return false;
  return isPaymentOutboxCommandType(command.commandType) && (
    ['rejected', 'conflict'].includes(command.status) ||
    (['pending', 'blocked'].includes(command.status) && (
      Number(command.retryCount) > 0 ||
      historyAttemptCount === undefined ||
      historyAttemptCount === null ||
      Number(historyAttemptCount) > 0 ||
      /^PAYMENT_PROOF_REQUIRED:/i.test(String(command.lastError || ''))
    ))
  );
}

/**
 * Validate the narrow proof returned by the actor-scoped server RPC.
 * The server has already checked processed_commands, payments, and the single
 * matching financial_ledger entry; the client repeats key identity/value checks.
 */
export function verifyAppliedPaymentEvidence(
  command: OutboxRecord,
  proof: VerifyProcessedPaymentRecoveryResult | null,
  activeAdminId: string
): AppliedPaymentEvidence {
  if (!isPaymentOutboxCommandType(command.commandType)) return { valid: false, reason: 'NOT_A_PAYMENT_COMMAND' };
  if (!activeAdminId || command.actorAdminId !== activeAdminId) return { valid: false, reason: 'ACCOUNT_MISMATCH' };
  if (!proof?.verified) return { valid: false, reason: proof?.reason || 'SERVER_DID_NOT_CONFIRM_PAYMENT' };

  const payload = (command.payload || {}) as Record<string, unknown>;
  const amountMinor = Number(payload.amountMinor ?? payload.amount_minor);
  const customerId = String(payload.customerId ?? payload.customer_id ?? '');
  const paymentMethod = String(payload.paymentMethod ?? payload.payment_method ?? '').toUpperCase();
  const reference = String(payload.reference ?? '').trim();

  if (
    proof.commandId !== command.commandId ||
    !String(proof.paymentId || '').trim() ||
    proof.customerId !== customerId ||
    Number(proof.amountMinor) !== amountMinor ||
    String(proof.paymentMethod || '').toUpperCase() !== paymentMethod ||
    String(proof.reference || '').trim() !== reference ||
    Number(proof.ledgerEntryCount) !== 1 ||
    Number(proof.ledgerTotalMinor) !== amountMinor
  ) {
    return { valid: false, reason: 'SERVER_PROOF_DOES_NOT_MATCH_LOCAL_COMMAND' };
  }
  return { valid: true };
}

export async function reconcileAlreadyAppliedPayment(
  commandId: string,
  activeAdminId: string
): Promise<{ success: boolean; reason?: string; safeToRetry?: boolean }> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { success: false, reason: 'ONLINE_REQUIRED' };
  }
  if (!activeAdminId) return { success: false, reason: 'ACCOUNT_NOT_VERIFIED' };

  const initialSession = await authService.getCurrentSession();
  const initialActorId = String((initialSession as any)?.userId ?? (initialSession as any)?.id ?? '');
  if (initialActorId !== activeAdminId) return { success: false, reason: 'ACTIVE_ACCOUNT_CHANGED' };

  const command = (await localDb.listOutbox()).find(item => item.commandId === commandId);
  if (!command || command.actorAdminId !== activeAdminId) {
    return { success: false, reason: 'COMMAND_NOT_FOUND_FOR_ACTIVE_ACCOUNT' };
  }
  const initialHistory = await localDb.getHistoryByCommandId(commandId);
  if (!isPaymentReconciliationCandidate(command, initialHistory?.attemptCount)) {
    return { success: false, reason: 'NOT_A_RECONCILABLE_PAYMENT_ATTEMPT' };
  }

  const payload = (command.payload || {}) as Record<string, unknown>;
  const amountMinor = Number(payload.amountMinor ?? payload.amount_minor);
  const customerId = String(payload.customerId ?? payload.customer_id ?? '');
  const paymentMethod = String(payload.paymentMethod ?? payload.payment_method ?? '');
  if (!customerId || !Number.isSafeInteger(amountMinor) || amountMinor <= 0 || !paymentMethod) {
    return { success: false, reason: 'LOCAL_PAYMENT_PAYLOAD_INCOMPLETE' };
  }

  const { data: proof, error } = await rpcVerifyProcessedPaymentForSyncRecovery({
    commandId: command.commandId,
    paymentId: String(payload.id ?? ''),
    customerId,
    amountMinor,
    paymentMethod,
    reference: String(payload.reference ?? ''),
  });
  if (error) return { success: false, reason: 'SERVER_VERIFICATION_FAILED: ' + error };
  if (proof?.verified !== true) {
    return {
      success: false,
      reason: proof?.reason || 'SERVER_PAYMENT_PROOF_INCONCLUSIVE',
      safeToRetry: proof?.reason === 'PAYMENT_AND_PROCESSED_COMMAND_NOT_FOUND',
    };
  }

  const evidence = verifyAppliedPaymentEvidence(command, proof, activeAdminId);
  if (!evidence.valid) return { success: false, reason: evidence.reason };
  if (!proof?.paymentId) return { success: false, reason: 'SERVER_PROOF_MISSING_PAYMENT_ID' };

  // Re-check account and command before rolling back any optimistic local state.
  const prePullSession = await authService.getCurrentSession();
  const prePullActorId = String((prePullSession as any)?.userId ?? (prePullSession as any)?.id ?? '');
  if (prePullActorId !== activeAdminId) return { success: false, reason: 'ACTIVE_ACCOUNT_CHANGED' };
  const prePullCommand = (await localDb.listOutbox()).find(item => item.commandId === commandId);
  const prePullHistory = await localDb.getHistoryByCommandId(commandId);
  if (
    !prePullCommand ||
    prePullCommand.actorAdminId !== activeAdminId ||
    !isPaymentReconciliationCandidate(prePullCommand, prePullHistory?.attemptCount) ||
    JSON.stringify(prePullCommand.payload) !== JSON.stringify(command.payload)
  ) {
    return { success: false, reason: 'LOCAL_COMMAND_CHANGED_BEFORE_RECONCILIATION' };
  }

  // Remove only this command's optimistic local mutation before the authoritative
  // pull. If the pull fails, the command remains unresolved and can be retried;
  // if it succeeds, the canonical payment/ledger rows repopulate the read model.
  await localDb.runTransaction(['kvStore', 'mutationSnapshots', 'optimisticOverlays'], 'readwrite', tx => {
    localDb.rollbackMutationSnapshotWithTx(tx, commandId);
    localDb.removeOverlaysForCommandWithTx(tx, commandId);
  });

  // Pull the canonical payment/ledger rows before accepting the local Outbox command.
  const pull = await globalSyncBridge.requestLatestDataReload();
  if (pull.needsReconciliation) {
    return { success: false, reason: 'AUTHORITATIVE_SYNC_RECONCILIATION_REQUIRED' };
  }

  // A successful cursor pull is not enough by itself: verify that the canonical
  // payment and its single linked ledger row are now present in this local read model.
  const requestedPaymentId = String(payload.id || '');
  if (requestedPaymentId && requestedPaymentId !== proof.paymentId) {
    const staleLocalPayment = await localDb.get<Record<string, unknown>>('payments', requestedPaymentId);
    if (
      staleLocalPayment &&
      staleLocalPayment.commandId === commandId &&
      staleLocalPayment.actorAdminId === activeAdminId
    ) {
      return { success: false, reason: 'STALE_LOCAL_PAYMENT_ID_REMAINS_AFTER_ROLLBACK' };
    }
  }
  const canonicalPayment = await localDb.get<Record<string, unknown>>('payments', proof.paymentId);
  const canonicalPaymentMatches = Boolean(
    canonicalPayment &&
    canonicalPayment.commandId === commandId &&
    canonicalPayment.actorAdminId === activeAdminId &&
    canonicalPayment.customerId === customerId &&
    Number(canonicalPayment.amountMinor) === amountMinor &&
    String(canonicalPayment.paymentMethod || '').toUpperCase() === paymentMethod.toUpperCase() &&
    String(canonicalPayment.reference || '').trim() === String(payload.reference || '').trim()
  );
  const canonicalLedgerRows = (await localDb.list<Record<string, unknown>>('financialLedger')).filter(row =>
    isCanonicalPaymentLedgerRow(row, proof.paymentId!, customerId, amountMinor, activeAdminId)
  );
  if (!canonicalPaymentMatches || canonicalLedgerRows.length !== 1) {
    return { success: false, reason: 'CANONICAL_PAYMENT_OR_LEDGER_NOT_PRESENT_LOCALLY' };
  }

  const finalSession = await authService.getCurrentSession();
  const finalActorId = String((finalSession as any)?.userId ?? (finalSession as any)?.id ?? '');
  if (finalActorId !== activeAdminId) return { success: false, reason: 'ACTIVE_ACCOUNT_CHANGED' };

  const latestCommand = (await localDb.listOutbox()).find(item => item.commandId === commandId);
  const latestHistory = await localDb.getHistoryByCommandId(commandId);
  if (
    !latestCommand ||
    latestCommand.actorAdminId !== activeAdminId ||
    !isPaymentReconciliationCandidate(latestCommand, latestHistory?.attemptCount) ||
    JSON.stringify(latestCommand.payload) !== JSON.stringify(command.payload)
  ) {
    return { success: false, reason: 'LOCAL_COMMAND_CHANGED_DURING_RECONCILIATION' };
  }

  const now = new Date().toISOString();
  const completedAt = proof?.paymentCreatedAt || proof?.processedAt || now;
  const nextPayload = {
    ...((latestCommand.payload || {}) as Record<string, unknown>),
    id: proof.paymentId,
  };
  const nextCommand: OutboxRecord = {
    ...latestCommand,
    aggregateId: proof.paymentId!,
    payload: nextPayload,
    status: 'accepted',
    lastError: undefined,
    serverProcessedAt: proof?.processedAt || completedAt,
  };
  const previousHistory = await localDb.getHistoryByCommandId(command.commandId);
  const nextHistory: SyncHistoryRecord = previousHistory
    ? {
        ...previousHistory,
        entityId: proof.paymentId!,
        state: 'SUCCESS',
        completedAt,
        errorClass: undefined,
        errorMessage: undefined,
        errorDetails: undefined,
        errorHint: undefined,
        failureStage: undefined,
        retryEligible: false,
        rpcReached: true,
        updatedAt: now,
      }
    : {
        historyId: command.commandId,
        commandId: command.commandId,
        groupId: command.groupId,
        commandType: command.commandType,
        entityType: command.aggregateType,
        entityId: proof.paymentId!,
        state: 'SUCCESS',
        createdAt: command.createdAt || now,
        updatedAt: now,
        completedAt,
        attemptCount: Number(command.retryCount) || 0,
        retryEligible: false,
        rpcReached: true,
      };

  await localDb.runTransaction(['outbox', 'syncHistory'], 'readwrite', tx => {
    localDb.saveOutboxWithTx(tx, nextCommand);
    localDb.saveHistoryWithTx(tx, nextHistory);
  });
  syncEventEmitter.emit({
    type: 'command_status_changed',
    commandId: command.commandId,
    groupId: command.groupId,
    newState: 'SUCCEEDED',
    timestamp: now,
  });
  return { success: true };
}


/**
 * Return every safe transport failure for the active account in oldest-first
 * order. Causal ordering is enforced by OutboxScheduler per aggregate, so an
 * unrelated permanent/BIN blocker must not stop independent commands.
 */
/**
 * Requeue every known-safe transient failure in oldest-first order.
 * The dependency-aware scheduler enforces FIFO within order/customer aggregates
 * and keeps descendants behind unresolved predecessors, while allowing unrelated
 * operations to continue instead of globally stalling the queue.
 */
export function getOldestFirstSafeRetryCommands(
  commands: OutboxRecord[],
  activeAdminId: string,
  isMissingBusinessDay: (command: OutboxRecord) => boolean,
  isBinRequired: (command: OutboxRecord) => boolean,
  includeCommandIds?: Set<string>
): OutboxRecord[] {
  if (!activeAdminId) return [];
  return commands
    .filter(command =>
      command.actorAdminId === activeAdminId &&
      command.status === 'rejected' &&
      !isPaymentOutboxCommandType(command.commandType) &&
      (!includeCommandIds || includeCommandIds.has(command.commandId))
    )
    .filter(command =>
      isRetryableOutboxError(command.lastError) &&
      !isMissingBusinessDay(command) &&
      !isBinRequired(command) &&
      !String(command.lastError || '').includes('RESET_GENERATION_MISMATCH')
    )
    .sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());
}
