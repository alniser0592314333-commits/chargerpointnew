import { describe, expect, it } from 'vitest';
import { FinancialLedgerEntity, PaymentEntity } from '../../domain/models';
import { OutboxRecord } from '../localDb/localDb';
import { verifyAppliedPaymentEvidence } from './syncRecovery';

const command = {
  commandId: 'payment-command',
  commandType: 'CREATE_PAYMENT',
  aggregateType: 'payments',
  aggregateId: 'payment-command',
  payload: {
    id: 'payment-command',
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

const payment = {
  id: 'payment-command',
  commandId: 'payment-command',
  customerId: 'customer-1',
  amountMinor: 1300,
  paymentMethod: 'CASH',
  reference: 'cash received',
  actorAdminId: 'admin-1',
  createdAt: '2026-12-01T13:47:47.000Z',
} as PaymentEntity;

const ledger = {
  id: 'ledger-1',
  eventType: 'PAYMENT',
  amountMinor: 1300,
  customerId: 'customer-1',
  actorAdminId: 'admin-1',
  referenceId: 'payment-command',
  createdAt: '2026-12-01T13:47:47.000Z',
} as FinancialLedgerEntity;

describe('authoritative applied-payment reconciliation evidence', () => {
  it('accepts only the exact payment and one matching ledger row', () => {
    expect(verifyAppliedPaymentEvidence(command, payment, [ledger], 'admin-1')).toEqual({ valid: true });
  });

  it('refuses to reconcile when the authoritative payment is absent', () => {
    expect(verifyAppliedPaymentEvidence(command, null, [ledger], 'admin-1').valid).toBe(false);
  });

  it('refuses mismatched amounts, customer, actor, or payment reference', () => {
    expect(verifyAppliedPaymentEvidence(command, { ...payment, amountMinor: 1299 }, [ledger], 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...payment, customerId: 'customer-2' }, [ledger], 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, payment, [ledger], 'admin-2').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...payment, reference: 'different' }, [ledger], 'admin-1').valid).toBe(false);
  });

  it('refuses missing or duplicate financial ledger entries', () => {
    expect(verifyAppliedPaymentEvidence(command, payment, [], 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, payment, [ledger, { ...ledger, id: 'ledger-2' }], 'admin-1').valid).toBe(false);
  });
});
