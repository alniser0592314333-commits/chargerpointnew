import { describe, expect, test } from 'vitest';
import { isPendingLedgerOverlayAlreadyAuthoritative } from '../components/pages/dayOrdersStore';

describe('pending customer payment overlay reconciliation', () => {
  const overlay = {
    commandId: 'payment-1:ledger',
    mutationKey: 'customer:customer-1',
    entityType: 'ledger',
    entityId: 'payment-1',
    operation: 'CREATE' as const,
    entityPayload: {
      customerId: 'customer-1',
      eventType: 'PAYMENT',
      amountMinor: 24000,
      referenceId: 'payment-1',
    },
    sequence: 2,
    createdAt: '2027-01-02T08:00:00.000Z',
    status: 'PENDING' as const,
  };

  test('does not project a pending payment overlay after its canonical ledger row has arrived', () => {
    const authoritative = [{
      id: 'ledger-canonical-1',
      customerId: 'customer-1',
      eventType: 'PAYMENT',
      amountMinor: 24000,
      referenceId: 'payment-1',
    }];

    expect(isPendingLedgerOverlayAlreadyAuthoritative('customer-1', overlay, authoritative)).toBe(true);
  });

  test('keeps the pending payment visible before the canonical ledger row arrives', () => {
    expect(isPendingLedgerOverlayAlreadyAuthoritative('customer-1', overlay, [])).toBe(false);
  });

  test('does not confuse another payment of the same amount with this command', () => {
    const authoritative = [{
      id: 'ledger-canonical-other',
      customerId: 'customer-1',
      eventType: 'PAYMENT',
      amountMinor: 24000,
      referenceId: 'payment-other',
    }];

    expect(isPendingLedgerOverlayAlreadyAuthoritative('customer-1', overlay, authoritative)).toBe(false);
  });

  test('does not match a ledger event belonging to another customer', () => {
    const authoritative = [{
      id: 'ledger-canonical-1',
      customerId: 'customer-2',
      eventType: 'PAYMENT',
      amountMinor: 24000,
      referenceId: 'payment-1',
    }];

    expect(isPendingLedgerOverlayAlreadyAuthoritative('customer-1', overlay, authoritative)).toBe(false);
  });
});
