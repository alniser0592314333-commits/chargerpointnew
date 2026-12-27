import { describe, expect, it } from 'vitest';
import { OutboxRecord } from '../localDb/localDb';
import { VerifyProcessedPaymentRecoveryResult } from '../../services/supabase/client';
import { verifyAppliedPaymentEvidence } from './syncRecovery';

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
