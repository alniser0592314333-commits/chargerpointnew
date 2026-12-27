import { FinancialLedgerEntity, PaymentEntity } from '../../domain/models';
import { localDb, OutboxRecord, SyncHistoryRecord } from '../localDb/localDb';
import { syncEventEmitter } from './syncEngine';
import { globalSyncBridge } from './syncBridge';

export interface AppliedPaymentEvidence {
  valid: boolean;
  reason?: string;
}

/**
 * A payment idempotency conflict must never be replayed. It may be reconciled
 * locally only after a pull-only authoritative refresh proves that the exact
 * payment and its single matching ledger entry already exist on the server.
 */
export function verifyAppliedPaymentEvidence(
  command: OutboxRecord,
  payment: PaymentEntity | null,
  ledgerRows: FinancialLedgerEntity[],
  activeAdminId: string
): AppliedPaymentEvidence {
  if (command.commandType !== 'CREATE_PAYMENT') return { valid: false, reason: 'NOT_A_PAYMENT_COMMAND' };
  if (!activeAdminId || command.actorAdminId !== activeAdminId) return { valid: false, reason: 'ACCOUNT_MISMATCH' };
  const payload = (command.payload || {}) as Record<string, unknown>;
  if (!payment) return { valid: false, reason: 'PAYMENT_NOT_FOUND_AFTER_AUTHORITATIVE_PULL' };

  const amountMinor = Number(payload.amountMinor ?? payload.amount_minor);
  const customerId = String(payload.customerId ?? payload.customer_id ?? '');
  const paymentMethod = String(payload.paymentMethod ?? payload.payment_method ?? '').toUpperCase();
  const reference = String(payload.reference ?? '').trim();

  if (
    payment.id !== command.commandId ||
    payment.commandId !== command.commandId ||
    payment.customerId !== customerId ||
    Number(payment.amountMinor) !== amountMinor ||
    String(payment.paymentMethod || '').toUpperCase() !== paymentMethod ||
    payment.actorAdminId !== activeAdminId ||
    (reference && String(payment.reference || '').trim() !== reference)
  ) {
    return { valid: false, reason: 'PAYMENT_DETAILS_DO_NOT_MATCH_LOCAL_COMMAND' };
  }

  const matchingLedger = ledgerRows.filter(row =>
    row.eventType === 'PAYMENT' && row.referenceId === command.commandId
  );
  if (matchingLedger.length !== 1) {
    return { valid: false, reason: 'EXPECTED_EXACTLY_ONE_PAYMENT_LEDGER_ENTRY' };
  }
  const ledger = matchingLedger[0];
  if (
    Number(ledger.amountMinor) !== amountMinor ||
    ledger.customerId !== customerId ||
    ledger.actorAdminId !== activeAdminId
  ) {
    return { valid: false, reason: 'PAYMENT_LEDGER_DETAILS_DO_NOT_MATCH' };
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

  const command = (await localDb.listOutbox()).find(item => item.commandId === commandId);
  if (!command || command.actorAdminId !== activeAdminId) {
    return { success: false, reason: 'COMMAND_NOT_FOUND_FOR_ACTIVE_ACCOUNT' };
  }
  const conflictText = String(command.lastError || '');
  if (
    command.commandType !== 'CREATE_PAYMENT' ||
    !/IDEMPOTENCY_CONFLICT|Idempotency Conflict/i.test(conflictText)
  ) {
    return { success: false, reason: 'NOT_A_RECONCILABLE_PAYMENT_CONFLICT' };
  }

  const pull = await globalSyncBridge.requestLatestDataReload();
  if (pull.needsReconciliation) {
    return { success: false, reason: 'AUTHORITATIVE_SYNC_RECONCILIATION_REQUIRED' };
  }

  const payment = await localDb.get<PaymentEntity>('payments', command.commandId);
  const ledgerRows = await localDb.list<FinancialLedgerEntity>('financialLedger');
  const evidence = verifyAppliedPaymentEvidence(command, payment, ledgerRows, activeAdminId);
  if (!evidence.valid) return { success: false, reason: evidence.reason };

  const now = new Date().toISOString();
  const nextCommand: OutboxRecord = {
    ...command,
    status: 'accepted',
    lastError: undefined,
    serverProcessedAt: payment!.createdAt || now,
  };
  const previousHistory = await localDb.getHistoryByCommandId(command.commandId);
  const nextHistory: SyncHistoryRecord = previousHistory
    ? {
        ...previousHistory,
        state: 'SUCCESS',
        completedAt: payment!.createdAt || now,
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
        completedAt: payment!.createdAt || now,
        attemptCount: Number(command.retryCount) || 0,
        errorClass: undefined,
        errorMessage: undefined,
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
