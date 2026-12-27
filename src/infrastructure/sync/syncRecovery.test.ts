import { describe, expect, it } from 'vitest';
import { OutboxRecord } from '../localDb/localDb';
import { VerifyProcessedPaymentRecoveryResult } from '../../services/supabase/client';
import { getOldestFirstSafeTransportRetryPrefix, isPotentiallyAppliedPaymentConflict, verifyAppliedPaymentEvidence } from './syncRecovery';

const command = {
  commandId: 'payment-command',
  commandType: 'CREATE_PAYMENT',
  aggregateType: 'payments',
  aggregateId: 'payment-row-id',
  payload: {
    id: 'payment-row-id',
    commandId: 'payment-command',
    customerId: 'customer-1',
    amountMinor: 1300,
    paymentMethod: 'CASH',
    reference: 'cash received',
  },
  actorAdminId: 'admin-1',
  status: 'rejected',
  lastError: 'IDEMPOTENCY_CONFLICT: already executed with different payload',
  createdAt: '2026-12-01T13:47:32.000Z',
} as OutboxRecord;

const proof = {
  verified: true,
  commandId: 'payment-command',
  paymentId: 'payment-row-id',
  customerId: 'customer-1',
  amountMinor: 1300,
  paymentMethod: 'CASH',
  reference: 'cash received',
  processedAt: '2026-12-01T13:47:48.000Z',
  paymentCreatedAt: '2026-12-01T13:47:47.000Z',
  ledgerEntryCount: 1,
  ledgerTotalMinor: 1300,
} as VerifyProcessedPaymentRecoveryResult;

describe('authoritative applied-payment reconciliation evidence', () => {
  it('accepts the exact server proof when the payment row ID differs from the outbox command ID', () => {
    expect(verifyAppliedPaymentEvidence(command, proof, 'admin-1')).toEqual({ valid: true });
  });

  it('compares payment method without case sensitivity', () => {
    expect(verifyAppliedPaymentEvidence(command, { ...proof, paymentMethod: 'cash' }, 'admin-1')).toEqual({ valid: true });
  });

  it('rejects a proof that points to a different payment row', () => {
    expect(verifyAppliedPaymentEvidence(command, { ...proof, paymentId: 'another-payment-row' }, 'admin-1').valid).toBe(false);
  });

  it('uses the command ID as the payment ID only for legacy payloads without an explicit row ID', () => {
    const legacyCommand = {
      ...command,
      payload: { ...(command.payload as Record<string, unknown>), id: undefined },
    } as OutboxRecord;
    const legacyProof = { ...proof, paymentId: command.commandId };
    expect(verifyAppliedPaymentEvidence(legacyCommand, legacyProof, 'admin-1')).toEqual({ valid: true });
  });

  it('refuses missing or negative server proof', () => {
    expect(verifyAppliedPaymentEvidence(command, null, 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...proof, verified: false, reason: 'PAYMENT_NOT_FOUND' }, 'admin-1').valid).toBe(false);
  });

  it('refuses mismatched command, amount, customer, actor, payment method, or reference', () => {
    expect(verifyAppliedPaymentEvidence(command, { ...proof, commandId: 'other' }, 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...proof, amountMinor: 1299 }, 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...proof, customerId: 'customer-2' }, 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, proof, 'admin-2').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...proof, paymentMethod: 'CARD' }, 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...proof, reference: 'different' }, 'admin-1').valid).toBe(false);
  });

  it('refuses missing or duplicate ledger evidence', () => {
    expect(verifyAppliedPaymentEvidence(command, { ...proof, ledgerEntryCount: 0 }, 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...proof, ledgerEntryCount: 2 }, 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...proof, ledgerTotalMinor: 2600 }, 'admin-1').valid).toBe(false);
  });
});


describe('oldest-first safe transport retry ordering', () => {
  const retryCommand = (overrides: Partial<OutboxRecord>): OutboxRecord => ({
    ...command,
    commandId: 'retry-command',
    commandType: 'CREATE_ORDER',
    actorAdminId: 'admin-1',
    status: 'rejected',
    lastError: 'Load failed',
    createdAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  } as OutboxRecord);
  const isMissingDay = (item: OutboxRecord) => String(item.lastError || '').includes('MISSING_BUSINESS_DAY');
  const isBin = (item: OutboxRecord) => String(item.lastError || '').includes('BIN_REQUIRED');

  it('stops at an older BIN-required command instead of letting newer transport failures overtake it', () => {
    const commands = [
      retryCommand({ commandId: 'newer', createdAt: '2026-12-01T12:00:00.000Z' }),
      retryCommand({ commandId: 'oldest-bin', createdAt: '2026-12-01T09:00:00.000Z', lastError: 'BIN_REQUIRED' }),
    ];
    expect(getOldestFirstSafeTransportRetryPrefix(commands, 'admin-1', isMissingDay, isBin)).toEqual([]);
  });

  it('returns only the safe prefix before an older permanent or reset-generation failure', () => {
    const commands = [
      retryCommand({ commandId: 'safe-1', createdAt: '2026-12-01T09:00:00.000Z' }),
      retryCommand({ commandId: 'permanent', createdAt: '2026-12-01T10:00:00.000Z', lastError: 'INVALID_UUID_IDENTIFIER' }),
      retryCommand({ commandId: 'safe-2', createdAt: '2026-12-01T11:00:00.000Z' }),
    ];
    expect(getOldestFirstSafeTransportRetryPrefix(commands, 'admin-1', isMissingDay, isBin).map(item => item.commandId)).toEqual(['safe-1']);
    const resetCommands = [
      retryCommand({ commandId: 'reset', lastError: 'RESET_GENERATION_MISMATCH' }),
      retryCommand({ commandId: 'after-reset', createdAt: '2026-12-01T11:00:00.000Z' }),
    ];
    expect(getOldestFirstSafeTransportRetryPrefix(resetCommands, 'admin-1', isMissingDay, isBin)).toEqual([]);
  });

  it('does not allow commands from another account or an empty identity into the retry batch', () => {
    const commands = [retryCommand({ actorAdminId: 'admin-2' })];
    expect(getOldestFirstSafeTransportRetryPrefix(commands, 'admin-1', isMissingDay, isBin)).toEqual([]);
    expect(getOldestFirstSafeTransportRetryPrefix(commands, '', isMissingDay, isBin)).toEqual([]);
  });
});


describe('payment conflict candidate classification', () => {
  it('recognizes the actual SyncEngine CONFLICT-prefixed idempotency failure', () => {
    expect(isPotentiallyAppliedPaymentConflict({
      ...command,
      status: 'rejected',
      lastError: 'CONFLICT: Idempotency Conflict: command already processed',
    } as OutboxRecord)).toBe(true);
  });

  it('does not treat a transport failure or a non-payment command as a payment conflict', () => {
    expect(isPotentiallyAppliedPaymentConflict({
      ...command,
      lastError: 'NETWORK: Load failed',
    } as OutboxRecord)).toBe(false);
    expect(isPotentiallyAppliedPaymentConflict({
      ...command,
      commandType: 'CREATE_ORDER',
    } as OutboxRecord)).toBe(false);
  });
});
