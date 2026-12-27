import { localDb, OutboxRecord, SyncHistoryRecord } from '../localDb/localDb';
import { isSafeTransportRetryError, syncEventEmitter } from './syncEngine';
import { globalSyncBridge } from './syncBridge';
import { rpcVerifyProcessedPaymentForSyncRecovery, VerifyProcessedPaymentRecoveryResult } from '../../services/supabase/client';
import { authService } from '../../services/auth/authService';

export interface AppliedPaymentEvidence {
  valid: boolean;
  reason?: string;
}

/** A payment conflict is only a candidate for proof; it is never accepted without server evidence. */
export function isPotentiallyAppliedPaymentConflict(command: OutboxRecord): boolean {
  if (command.commandType !== 'CREATE_PAYMENT' || !['rejected', 'conflict'].includes(command.status)) return false;
  const error = String(command.lastError || '');
  return /^CONFLICT\s*:/i.test(error) ||
    /IDEMPOTENCY_CONFLICT|Idempotency Conflict/i.test(error);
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
  if (command.commandType !== 'CREATE_PAYMENT') return { valid: false, reason: 'NOT_A_PAYMENT_COMMAND' };
  if (!activeAdminId || command.actorAdminId !== activeAdminId) return { valid: false, reason: 'ACCOUNT_MISMATCH' };
  if (!proof?.verified) return { valid: false, reason: proof?.reason || 'SERVER_DID_NOT_CONFIRM_PAYMENT' };

  const payload = (command.payload || {}) as Record<string, unknown>;
  const amountMinor = Number(payload.amountMinor ?? payload.amount_minor);
  const customerId = String(payload.customerId ?? payload.customer_id ?? '');
  const paymentMethod = String(payload.paymentMethod ?? payload.payment_method ?? '').toUpperCase();
  const reference = String(payload.reference ?? '').trim();

  if (
    proof.commandId !== command.commandId ||
    String(proof.paymentId || '') !== String(payload.id || command.commandId) ||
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
): Promise<{ success: boolean; reason?: string }> {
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
  const conflictText = String(command.lastError || '');
  if (!isPotentiallyAppliedPaymentConflict(command)) {
    return { success: false, reason: 'NOT_A_RECONCILABLE_PAYMENT_CONFLICT' };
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
    customerId,
    amountMinor,
    paymentMethod,
    reference: String(payload.reference ?? ''),
  });
  if (error) return { success: false, reason: 'SERVER_VERIFICATION_FAILED: ' + error };

  const evidence = verifyAppliedPaymentEvidence(command, proof, activeAdminId);
  if (!evidence.valid) return { success: false, reason: evidence.reason };

  // Pull the canonical payment/ledger change rows before changing local command state.
  const pull = await globalSyncBridge.requestLatestDataReload();
  if (pull.needsReconciliation) {
    return { success: false, reason: 'AUTHORITATIVE_SYNC_RECONCILIATION_REQUIRED' };
  }

  const finalSession = await authService.getCurrentSession();
  const finalActorId = String((finalSession as any)?.userId ?? (finalSession as any)?.id ?? '');
  if (finalActorId !== activeAdminId) return { success: false, reason: 'ACTIVE_ACCOUNT_CHANGED' };

  const latestCommand = (await localDb.listOutbox()).find(item => item.commandId === commandId);
  if (
    !latestCommand ||
    latestCommand.actorAdminId !== activeAdminId ||
    !['rejected', 'conflict'].includes(latestCommand.status) ||
    JSON.stringify(latestCommand.payload) !== JSON.stringify(command.payload) ||
    !/IDEMPOTENCY_CONFLICT|Idempotency Conflict/i.test(String(latestCommand.lastError || ''))
  ) {
    return { success: false, reason: 'LOCAL_COMMAND_CHANGED_DURING_RECONCILIATION' };
  }

  const now = new Date().toISOString();
  const completedAt = proof?.paymentCreatedAt || proof?.processedAt || now;
  const nextCommand: OutboxRecord = {
    ...latestCommand,
    status: 'accepted',
    lastError: undefined,
    serverProcessedAt: proof?.processedAt || completedAt,
  };
  const previousHistory = await localDb.getHistoryByCommandId(command.commandId);
  const nextHistory: SyncHistoryRecord = previousHistory
    ? {
        ...previousHistory,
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
        entityId: command.aggregateId,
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
 * Preserve strict oldest-first ordering for rejected commands belonging to the
 * active account. Retry only the uninterrupted prefix of known-safe transport
 * failures; an older credential, missing-day, reset-generation, or permanent
 * failure must be resolved before a newer rejected command can be replayed.
 */
export function getOldestFirstSafeTransportRetryPrefix(
  commands: OutboxRecord[],
  activeAdminId: string,
  isMissingBusinessDay: (command: OutboxRecord) => boolean,
  isBinRequired: (command: OutboxRecord) => boolean
): OutboxRecord[] {
  if (!activeAdminId) return [];
  const rejected = commands
    .filter(command => command.actorAdminId === activeAdminId && command.status === 'rejected')
    .sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());

  const retryablePrefix: OutboxRecord[] = [];
  for (const command of rejected) {
    const isSafe = isSafeTransportRetryError(command.lastError) &&
      !isMissingBusinessDay(command) &&
      !isBinRequired(command) &&
      !String(command.lastError || '').includes('RESET_GENERATION_MISMATCH');
    if (!isSafe) break;
    retryablePrefix.push(command);
  }
  return retryablePrefix;
}
