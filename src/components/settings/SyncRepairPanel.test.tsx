import { describe, expect, it } from 'vitest';
import { buildSyncRepairSummary } from './SyncRepairPanel';
import { OutboxRecord, SyncHistoryRecord } from '../../infrastructure/localDb/localDb';

const command = (overrides: Partial<OutboxRecord>): OutboxRecord => ({
  commandId: 'command-1',
  commandType: 'CREATE_ORDER',
  aggregateType: 'orders',
  aggregateId: 'order-1',
  payload: {},
  status: 'rejected',
  createdAt: '2026-12-24T08:00:00.000Z',
  actorAdminId: 'admin-a',
  ...overrides,
} as OutboxRecord);

describe('sync repair diagnosis', () => {
  it('offers only transport roots belonging to the active account for safe retry', () => {
    const result = buildSyncRepairSummary([
      command({ commandId: 'network', lastError: 'Load failed' }),
      command({ commandId: 'conflict', status: 'conflict', lastError: 'IDEMPOTENCY_CONFLICT' }),
      command({ commandId: 'other-account', actorAdminId: 'admin-b', lastError: 'Load failed' }),
      command({ commandId: 'validation', lastError: 'INVALID_UUID_IDENTIFIER' }),
    ], 'admin-a');

    expect(result.transportRoots.map(item => item.commandId)).toEqual(['network']);
    expect(result.conflicts.map(item => item.commandId)).toEqual(['conflict']);
    expect(result.permanent.map(item => item.commandId)).toEqual(['validation']);
  });

  it('separates missing-day and dependency-blocked operations from transport roots', () => {
    const result = buildSyncRepairSummary([
      command({ commandId: 'day', status: 'blocked', lastError: 'MISSING_BUSINESS_DAY' }),
      command({ commandId: 'blocked', status: 'blocked', lastError: 'Waiting for dependencies: root' }),
      command({ commandId: 'root', status: 'rejected', lastError: 'Load failed' }),
      command({ commandId: 'bin', status: 'blocked', commandType: 'CREATE_PAYMENT', lastError: 'BIN_REQUIRED' }),
    ], 'admin-a');

    expect(result.missingDay.map(item => item.commandId)).toEqual(['day']);
    expect(result.blocked.map(item => item.commandId)).toEqual(['blocked']);
    expect(result.transportRoots.map(item => item.commandId)).toEqual(['root']);
    // A blocked payment with unknown attempt history must be proven absent on
    // the server before it can be exposed for BIN authorization.
    expect(result.binRequired.map(item => item.commandId)).toEqual([]);
    expect(result.conflicts.map(item => item.commandId)).toContain('bin');

    const dayLinked = buildSyncRepairSummary([
      command({
        commandId: 'day-linked-order',
        status: 'blocked',
        lastError: 'Waiting for dependencies: day-123',
        payload: { dayId: 'day-123' },
      }),
    ], 'admin-a');
    expect(dayLinked.missingDay.map(item => item.commandId)).toEqual(['day-linked-order']);
  });

  it('shows pending attempted payments as proof conflicts, not BIN work', () => {
    const payment = command({
      commandId: 'payment-proof-required',
      commandType: 'CREATE_PAYMENT',
      status: 'pending',
      payload: { requiresBinAuthorization: true },
    });
    const result = buildSyncRepairSummary(
      [payment],
      'admin-a',
      [{ commandId: 'payment-proof-required', attemptCount: 1 } as SyncHistoryRecord]
    );
    expect(result.conflicts.map(item => item.commandId)).toEqual(['payment-proof-required']);
    expect(result.permanent).toHaveLength(0);
    expect(result.binRequired).toHaveLength(0);
  });

  it('shows a payment as BIN work only after server absence has been verified', () => {
    const result = buildSyncRepairSummary([
      command({
        commandId: 'payment-absence-verified',
        commandType: 'CREATE_PAYMENT',
        status: 'rejected',
        lastError: 'PAYMENT_ABSENCE_VERIFIED: NETWORK: Load failed',
        payload: { requiresBinAuthorization: true },
      }),
    ], 'admin-a');
    expect(result.binRequired.map(item => item.commandId)).toEqual(['payment-absence-verified']);
    expect(result.conflicts).toHaveLength(0);
  });

  it('never exposes a payment removed with its deleted customer as BIN work', () => {
    const result = buildSyncRepairSummary([
      command({
        commandId: 'deleted-customer-payment',
        commandType: 'CREATE_PAYMENT',
        status: 'blocked',
        lastError: 'PAYMENT_PROOF_REQUIRED: PAYMENT_REMOVED_WITH_DELETED_CUSTOMER',
        payload: { requiresBinAuthorization: true },
      }),
    ], 'admin-a');
    expect(result.conflicts.map(item => item.commandId)).toEqual(['deleted-customer-payment']);
    expect(result.binRequired).toHaveLength(0);
  });

  it('shows a proof-required marker as manual review even when history is unavailable', () => {
    const result = buildSyncRepairSummary([
      command({
        commandId: 'payment-proof-required',
        commandType: 'CREATE_PAYMENT',
        status: 'pending',
        lastError: 'PAYMENT_PROOF_REQUIRED: SERVER_VERIFICATION_FAILED: HTTP 404',
        payload: { requiresBinAuthorization: true },
      }),
    ], 'admin-a');
    expect(result.conflicts.map(item => item.commandId)).toEqual(['payment-proof-required']);
    expect(result.binRequired).toHaveLength(0);
  });

  it('does not report accepted or in-flight commands as missing-day repair work', () => {
    const result = buildSyncRepairSummary([
      command({ commandId: 'accepted-day', status: 'accepted', lastError: 'MISSING_BUSINESS_DAY', payload: { dayId: 'day-1' } }),
      command({ commandId: 'syncing-day', status: 'syncing', lastError: 'MISSING_BUSINESS_DAY', payload: { dayId: 'day-1' } }),
      command({ commandId: 'rejected-day', status: 'rejected', lastError: 'MISSING_BUSINESS_DAY', payload: { businessDayId: 'day-1' } }),
    ], 'admin-a');
    expect(result.missingDay.map(item => item.commandId)).toEqual(['rejected-day']);
  });

  it('does not show accepted commands as pending BIN work', () => {
    const result = buildSyncRepairSummary([
      command({ commandId: 'accepted-payment', commandType: 'CREATE_PAYMENT', status: 'accepted', payload: {} }),
    ], 'admin-a');
    expect(result.binRequired).toHaveLength(0);
  });

  it('does not classify an empty account identity as an owner', () => {
    const result = buildSyncRepairSummary([command({ actorAdminId: undefined })], '');
    expect(result.transportRoots).toHaveLength(0);
  });
  it('surfaces reset-generation commands as reconciliation work, never as a clean queue', () => {
    const result = buildSyncRepairSummary([
      command({
        commandId: 'held-after-cloud-reset',
        status: 'PENDING_RECONCILIATION',
        lastError: undefined,
      }),
    ], 'admin-a');

    expect(result.reconciliationRequired.map(item => item.commandId)).toEqual(['held-after-cloud-reset']);
    expect(result.transportRoots).toHaveLength(0);
    expect(result.blocked).toHaveLength(0);
    expect(result.permanent).toHaveLength(0);
  });

  it('surfaces commands without an owner account and never classifies them as retryable', () => {
    const result = buildSyncRepairSummary([
      command({ commandId: 'ownerless-command', actorAdminId: undefined, lastError: 'Load failed' }),
    ], 'admin-a');

    expect(result.unassigned.map(item => item.commandId)).toEqual(['ownerless-command']);
    expect(result.transportRoots).toHaveLength(0);
    expect(result.permanent).toHaveLength(0);
  });

});
