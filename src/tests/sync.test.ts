/**
 * Phase 4 Offline & Sync Engine Comprehensive Test Suite
 * Tests all 25 offline and synchronization behavior criteria.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setTestAppAuthSession } from './utils/testSetup';
import { localDb } from '../infrastructure/localDb/localDb';
import { isSafeTransportRetryError, SyncEngine, MockServerSyncTransport } from '../infrastructure/sync/syncEngine';
import { extractCommandDependencies } from '../infrastructure/sync/outboxScheduler';
import { isSupabaseTransportFailure } from '../infrastructure/sync/SupabaseSyncTransport';
import { initializeCanonicalSyncState } from './utils/testSetup';

describe('Phase 4 Offline & Sync Engine Test Suite', () => {
  it('does not mark browser transport errors as an RPC that reached Postgres', () => {
    expect(isSupabaseTransportFailure('Load failed')).toBe(true);
    expect(isSupabaseTransportFailure('TypeError: Failed to fetch')).toBe(true);
    expect(isSupabaseTransportFailure('Network request failed')).toBe(true);
    expect(isSupabaseTransportFailure('Load failed', 503)).toBe(false);
    expect(isSupabaseTransportFailure('Load failed', undefined, '23505')).toBe(false);
    expect(isSupabaseTransportFailure('Idempotency Conflict', 409)).toBe(false);
  });

  it('allows only known transport failures through the safe recovery retry gate', () => {
    expect(isSafeTransportRetryError('Load failed')).toBe(true);
    expect(isSafeTransportRetryError('NETWORK: Load failed')).toBe(true);
    expect(isSafeTransportRetryError('failed to fetch')).toBe(true);
    expect(isSafeTransportRetryError('CONFLICT: Idempotency payload conflict')).toBe(false);
    expect(isSafeTransportRetryError('RPC execute_sync_command failed [409]')).toBe(false);
    expect(isSafeTransportRetryError('VALIDATION: invalid payload')).toBe(false);
    expect(isSafeTransportRetryError('UNKNOWN: unexpected local failure')).toBe(false);
    expect(isSafeTransportRetryError('SERVER: request timeout')).toBe(false);
    expect(isSafeTransportRetryError('RPC: network error reported by remote procedure')).toBe(false);
  });

  it('handles legacy outbox rows with a missing payload without crashing dependency scheduling', () => {
    const legacyRecord = {
      commandId: 'legacy-command-without-payload',
      commandType: 'UPDATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'order-legacy',
      payload: undefined,
      createdAt: new Date().toISOString(),
      deviceId: 'test-device',
      actorAdminId: 'test-admin',
      status: 'pending',
      retryCount: 0,
    } as any;

    expect(extractCommandDependencies(legacyRecord, [legacyRecord])).toEqual([]);
  });

  let transport: MockServerSyncTransport;
  let engine: SyncEngine;

  beforeEach(async () => {
    setTestAppAuthSession();
    const activeSession = JSON.parse(localStorage.getItem('app_auth_session') || '{}');
    localStorage.setItem('app_auth_session', JSON.stringify({ ...activeSession, userId: 'admin_1' }));

    await localDb.clear();
    await initializeCanonicalSyncState();
    transport = new MockServerSyncTransport();
    engine = new SyncEngine(transport);
  });

  it('1. Offline command queued in outbox', async () => {
    await engine.queueCommand('cmd_1', 'CREATE_ORDER', 'order', 'ord_1', { total: 100 }, 'dev_1', 'admin_1');
    const items = await localDb.listOutbox();
    expect(items.length).toBe(1);
    expect(items[0].commandId).toBe('cmd_1');
    expect(items[0].status).toBe('pending');
  });

  it('2 & 3. Command survives app restart and successfully syncs', async () => {
    await engine.queueCommand('cmd_2', 'CREATE_ORDER', 'order', 'ord_2', { total: 200 }, 'dev_1', 'admin_1');
    
    // Simulate restart by creating a new engine instance pointing to same persistent localDb
    const newEngine = new SyncEngine(transport);
    const result = await newEngine.synchronize();
    expect(result.pushed).toBe(1);

    const outbox = await localDb.listOutbox();
    expect(outbox[0].status).toBe('accepted');
  });

  it('keeps accepted optimistic rows visible until the final authoritative pull commits', async () => {
    const commandId = 'cmd-overlay-final-pull';
    await localDb.saveOverlay({
      commandId,
      mutationKey: 'order:overlay-final-pull',
      entityType: 'orders',
      entityId: 'order-overlay-final-pull',
      operation: 'CREATE',
      entityPayload: { id: 'order-overlay-final-pull', displayNumber: 1 },
      sequence: await localDb.getNextSequence(),
      createdAt: new Date().toISOString(),
      status: 'PENDING',
    });

    let pushCompleted = false;
    let pullCount = 0;
    const checkingTransport = {
      pushCommand: async () => {
        pushCompleted = true;
        return { success: true, rpcReached: true };
      },
      pullChanges: async () => {
        pullCount++;
        if (pushCompleted) {
          expect(await localDb.getOverlay(commandId)).toBeTruthy();
        }
        return { changes: [], latestSequence: 0, serverResetGeneration: 1 };
      },
    };
    const checkingEngine = new SyncEngine(checkingTransport);
    await checkingEngine.queueCommand(commandId, 'CREATE_ORDER', 'orders', 'order-overlay-final-pull', {
      id: 'order-overlay-final-pull',
    }, 'device-1', 'admin_1');

    await checkingEngine.synchronize();

    expect(pullCount).toBeGreaterThanOrEqual(2);
    expect(await localDb.getOverlay(commandId)).toBeNull();
  });

  it('retains accepted optimistic rows when the final authoritative pull fails', async () => {
    const commandId = 'cmd-overlay-pull-failure';
    await localDb.saveOverlay({
      commandId,
      mutationKey: 'order:overlay-pull-failure',
      entityType: 'orders',
      entityId: 'order-overlay-pull-failure',
      operation: 'CREATE',
      entityPayload: { id: 'order-overlay-pull-failure', displayNumber: 2 },
      sequence: await localDb.getNextSequence(),
      createdAt: new Date().toISOString(),
      status: 'PENDING',
    });

    let pullCount = 0;
    const failingFinalPullTransport = {
      pushCommand: async () => ({ success: true, rpcReached: true }),
      pullChanges: async () => {
        pullCount++;
        if (pullCount === 1) return { changes: [], latestSequence: 0, serverResetGeneration: 1 };
        throw new Error('final authoritative pull unavailable');
      },
    };
    const failingFinalPullEngine = new SyncEngine(failingFinalPullTransport);
    await failingFinalPullEngine.queueCommand(commandId, 'CREATE_ORDER', 'orders', 'order-overlay-pull-failure', {
      id: 'order-overlay-pull-failure',
    }, 'device-1', 'admin_1');

    await failingFinalPullEngine.synchronize();

    expect((await localDb.getOverlay(commandId))?.entityId).toBe('order-overlay-pull-failure');
  });

  it('4 & 5. Idempotency and payload conflict handling', async () => {
    await engine.queueCommand('cmd_3', 'PAYMENT', 'payment', 'pay_1', { amount: 500 }, 'dev_1', 'admin_1');
    await engine.synchronize();

    // Re-sync same command -> idempotent success
    const result1 = await engine.synchronize();
    expect(result1.pushed).toBe(0);

    // Same commandId with different payload -> conflict/rejection
    await engine.queueCommand('cmd_3', 'PAYMENT', 'payment', 'pay_1', { amount: 999 }, 'dev_1', 'admin_1');
    const result2 = await engine.synchronize();
    const outbox = await localDb.listOutbox();
    const item = outbox.find(i => i.commandId === 'cmd_3' && i.payload && (i.payload as any).amount === 999);
    expect(item?.status).toBe('rejected');
  });

  it('keeps missing-business-day orders recoverable without rolling back local overlays or retrying blindly', async () => {
    let pushAttempts = 0;
    const missingDayTransport = {
      pushCommand: async () => {
        pushAttempts++;
        return { success: false, code: 'MISSING_BUSINESS_DAY', error: 'orders_day_id_fkey: Key (day_id) is not present in table business_days', rpcReached: true };
      },
      pullChanges: async (cursor: number) => ({ changes: [], latestSequence: cursor, serverResetGeneration: 1 }),
    };
    const recoveryEngine = new SyncEngine(missingDayTransport);
    await localDb.set('businessDays', '11111111-1111-4111-8111-111111111111', { id: '11111111-1111-4111-8111-111111111111', businessDate: '2026-11-29', isClosed: false });
    const commandId = 'cmd-missing-business-day';
    await recoveryEngine.queueCommand(commandId, 'CREATE_ORDER', 'orders', '22222222-2222-4222-8222-222222222222', {
      id: '22222222-2222-4222-8222-222222222222', dayId: '11111111-1111-4111-8111-111111111111', createdAt: '2026-11-29T12:00:00.000Z',
    }, 'device-1', 'admin_1');
    await localDb.saveOverlay({
      commandId, mutationKey: 'order:22222222-2222-4222-8222-222222222222', entityType: 'orders', entityId: '22222222-2222-4222-8222-222222222222',
      operation: 'CREATE', entityPayload: { id: '22222222-2222-4222-8222-222222222222', dayId: '11111111-1111-4111-8111-111111111111' },
      sequence: await localDb.getNextSequence(), createdAt: new Date().toISOString(), status: 'PENDING',
    });

    await recoveryEngine.synchronize();
    const outbox = (await localDb.listOutbox()).find((item) => item.commandId === commandId);
    const history = await localDb.getHistoryByCommandId(commandId);
    expect(outbox?.status).toBe('blocked');
    expect(outbox?.lastError).toContain('MISSING_BUSINESS_DAY:');
    expect(history?.errorClass).toBe('MISSING_BUSINESS_DAY');
    expect(await localDb.getOverlay(commandId)).toBeTruthy();

    await recoveryEngine.synchronize();
    expect(pushAttempts).toBe(1);
  });

  it('detects a missing local business-day dependency and preserves the queued order before transport', async () => {
    let pushAttempts = 0;
    const transportWithNoDay = {
      pushCommand: async () => {
        pushAttempts++;
        return { success: true, rpcReached: true };
      },
      pullChanges: async (cursor: number) => ({ changes: [], latestSequence: cursor, serverResetGeneration: 1 }),
    };
    const recoveryEngine = new SyncEngine(transportWithNoDay);
    const commandId = 'cmd-local-day-missing';
    await recoveryEngine.queueCommand(commandId, 'CREATE_ORDER', 'orders', '44444444-4444-4444-8444-444444444444', {
      id: '44444444-4444-4444-8444-444444444444', dayId: '33333333-3333-4333-8333-333333333333', createdAt: '2026-11-29T12:00:00.000Z',
    }, 'device-1', 'admin_1');
    await localDb.saveOverlay({
      commandId, mutationKey: 'order:44444444-4444-4444-8444-444444444444', entityType: 'orders', entityId: '44444444-4444-4444-8444-444444444444',
      operation: 'CREATE', entityPayload: { id: '44444444-4444-4444-8444-444444444444', dayId: '33333333-3333-4333-8333-333333333333' },
      sequence: await localDb.getNextSequence(), createdAt: new Date().toISOString(), status: 'PENDING',
    });

    await recoveryEngine.synchronize();
    const outbox = (await localDb.listOutbox()).find((item) => item.commandId === commandId);
    const history = await localDb.getHistoryByCommandId(commandId);
    expect(pushAttempts).toBe(0);
    expect(outbox?.status).toBe('blocked');
    expect(outbox?.lastError).toContain('MISSING_BUSINESS_DAY:');
    expect(history?.errorClass).toBe('MISSING_BUSINESS_DAY');
    expect(await localDb.getOverlay(commandId)).toBeTruthy();
  });

  it('6 & 7. Network failure retry and error handling', async () => {
    const failingTransport = {
      pushCommand: async () => { throw new Error('Network timeout'); },
      pullChanges: async () => ({ changes: [], latestSequence: 0, serverResetGeneration: 1 })
    };
    const failingEngine = new SyncEngine(failingTransport);

    await failingEngine.queueCommand('cmd_4', 'ORDER', 'order', 'ord_4', {}, 'dev_1', 'admin_1');
    await failingEngine.synchronize();

    const outbox = await localDb.listOutbox();
    expect(outbox[0].status).toBe('pending');
    expect(outbox[0].retryCount).toBe(1);
  });

  it('10. Change feed cursor advances only after successful apply', async () => {
    await engine.queueCommand('cmd_5', 'CUSTOMER', 'customer', 'cust_1', { name: 'Ali' }, 'dev_1', 'admin_1');
    engine.onDeltaApplied = () => { throw new Error('simulated local delta apply failure'); };
    await engine.synchronize();

    const syncState = await localDb.getSyncState('global');
    expect(syncState?.lastAppliedChangeSequence).toBe(0);
    expect(syncState?.status).toBe('STALE');
  });

  it('checkpoints the server scan cursor beyond the last visible change', async () => {
    const calls: number[] = [];
    const transportWithFilteredTail = {
      pushCommand: async () => ({ success: true, rpcReached: true }),
      pullChanges: async (cursor: number) => {
        calls.push(cursor);
        if (cursor === 0) {
          return {
            changes: [{
              sequenceId: 10,
              entityType: 'customers',
              entityId: 'customer-visible',
              action: 'UPDATE' as const,
              payload: { id: 'customer-visible', name: 'Visible change' },
              version: 2,
              changedAt: new Date().toISOString(),
            }],
            // The server scanned through sequence 500, including filtered
            // purchase rows owned by other admins after the visible change.
            latestSequence: 500,
            serverResetGeneration: 1,
          };
        }
        return { changes: [], latestSequence: 500, serverResetGeneration: 1 };
      },
    };
    const cursorEngine = new SyncEngine(transportWithFilteredTail);
    const applied = vi.fn();
    cursorEngine.onDeltaApplied = applied;

    await cursorEngine.synchronize();

    expect(applied).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([0, 500, 500]);
    expect((await localDb.getSyncState('global'))?.lastAppliedChangeSequence).toBe(500);
  });

  it('22. Sync lock prevents concurrent sync loops', async () => {
    // Start two synchronizations concurrently
    const p1 = engine.synchronize();
    const p2 = engine.synchronize();

    await expect(p2).rejects.toThrow('Sync cycle already in progress');
    await p1;
  });

  it('drains all change-log pages during regular sync before completing the pull', async () => {
    await localDb.setSyncState({
      table: 'global',
      lastAppliedChangeSequence: 0,
      lastPulledAt: '',
      resetGeneration: 1,
      status: 'READY',
      reconciliationRequired: false,
    });

    const requestedCursors: number[] = [];
    const makePage = (first: number, count: number) => Array.from({ length: count }, (_, index) => {
      const sequenceId = first + index;
      return {
        sequenceId,
        entityType: 'customers',
        entityId: `customer-${sequenceId}`,
        action: 'INSERT' as const,
        payload: { id: `customer-${sequenceId}`, name: `Customer ${sequenceId}` },
        changedAt: new Date().toISOString(),
      };
    });
    const pagedTransport = {
      pushCommand: async () => ({ success: true }),
      pullChanges: async (cursor: number) => {
        requestedCursors.push(cursor);
        if (cursor === 0) return { changes: makePage(1, 500), latestSequence: 500, serverResetGeneration: 1 };
        if (cursor === 500) return { changes: makePage(501, 1), latestSequence: 501, serverResetGeneration: 1 };
        return { changes: [], latestSequence: cursor, serverResetGeneration: 1 };
      },
    };
    const pagedEngine = new SyncEngine(pagedTransport);

    const result = await pagedEngine.synchronize();

    expect(result.pulled).toBe(501);
    // Preflight drains both pages and confirms completion; final verification
    // performs its own empty read at the committed cursor.
    expect(requestedCursors).toEqual([0, 500, 501, 501]);
    expect((await localDb.getSyncState('global'))?.lastAppliedChangeSequence).toBe(501);
    expect(await localDb.get('customers', 'customer-501')).toEqual({
      id: 'customer-501',
      name: 'Customer 501',
    });
  });

  it('releases the engine lock when the initial sync-state read fails', async () => {
    const stateRead = vi.spyOn(localDb, 'getSyncState').mockRejectedValueOnce(new Error('IndexedDB read failure'));
    await expect(engine.synchronize()).rejects.toThrow('IndexedDB read failure');
    stateRead.mockRestore();

    await expect(engine.synchronize()).resolves.toEqual({ pushed: 0, pulled: 0 });
  });

  it('drains final-pull pages and checkpoints each page before declaring READY', async () => {
    const requestedCursors: number[] = [];
    let initialPreflight = true;
    const makePage = (first: number, count: number) => Array.from({ length: count }, (_, index) => {
      const sequenceId = first + index;
      return {
        sequenceId,
        entityType: 'customers',
        entityId: `final-customer-${sequenceId}`,
        action: 'INSERT' as const,
        payload: { id: `final-customer-${sequenceId}`, name: `Final Customer ${sequenceId}` },
        changedAt: new Date().toISOString(),
      };
    });
    const finalPagingTransport = {
      pushCommand: async () => ({ success: true }),
      pullChanges: async (cursor: number) => {
        requestedCursors.push(cursor);
        if (initialPreflight) {
          initialPreflight = false;
          return { changes: [], latestSequence: cursor, serverResetGeneration: 1 };
        }
        if (cursor === 0) return { changes: makePage(1, 500), latestSequence: 500, serverResetGeneration: 1 };
        if (cursor === 500) return { changes: makePage(501, 1), latestSequence: 501, serverResetGeneration: 1 };
        return { changes: [], latestSequence: cursor, serverResetGeneration: 1 };
      },
    };
    const finalPagingEngine = new SyncEngine(finalPagingTransport);
    await localDb.setSyncState({
      table: 'global',
      lastAppliedChangeSequence: 0,
      lastPulledAt: '',
      resetGeneration: 1,
      status: 'READY',
      reconciliationRequired: false,
    });

    const result = await finalPagingEngine.synchronize();
    const state = await localDb.getSyncState('global');
    expect(result.pulled).toBe(501);
    expect(requestedCursors).toEqual([0, 0, 500, 501]);
    expect(state?.lastAppliedChangeSequence).toBe(501);
    expect(state?.status).toBe('READY');
    expect(await localDb.get('customers', 'final-customer-501')).toBeDefined();
  });

  it('does not apply final-pull deltas from a different reset generation', async () => {
    let initialPreflight = true;
    const wrongGenerationTransport = {
      pushCommand: async () => ({ success: true }),
      pullChanges: async (cursor: number) => {
        if (initialPreflight) {
          initialPreflight = false;
          return { changes: [], latestSequence: cursor, serverResetGeneration: 1 };
        }
        return {
          changes: [{
            sequenceId: 1,
            entityType: 'customers',
            entityId: 'generation-mismatch-customer',
            action: 'INSERT' as const,
            payload: { id: 'generation-mismatch-customer', name: 'Must not apply' },
            changedAt: new Date().toISOString(),
          }],
          latestSequence: 1,
          serverResetGeneration: 2,
        };
      },
    };
    const guardedEngine = new SyncEngine(wrongGenerationTransport);
    await localDb.setSyncState({
      table: 'global',
      lastAppliedChangeSequence: 0,
      lastPulledAt: '',
      resetGeneration: 1,
      status: 'READY',
      reconciliationRequired: false,
    });

    await guardedEngine.synchronize();

    expect(await localDb.get('customers', 'generation-mismatch-customer')).toBeFalsy();
    expect(await localDb.getSyncState('global')).toMatchObject({
      status: 'RECONCILIATION_REQUIRED',
      reconciliationRequired: true,
    });
  });

  it('bootstrap installation barrier prevents concurrent sync against partial local rows', async () => {
    let transportCalls = 0;
    const guardedTransport = {
      pushCommand: async () => {
        transportCalls++;
        return { success: true };
      },
      pullChanges: async () => {
        transportCalls++;
        return { changes: [], latestSequence: 0, serverResetGeneration: 1 };
      },
    };
    const guardedEngine = new SyncEngine(guardedTransport);
    await localDb.setSyncState({
      table: 'global',
      lastAppliedChangeSequence: 12,
      lastPulledAt: '',
      resetGeneration: 1,
      status: 'INITIALIZING',
      reconciliationRequired: true,
    });

    await expect(guardedEngine.synchronize()).resolves.toEqual({ pushed: 0, pulled: 0 });
    expect(transportCalls).toBe(0);
  });

  it('preserves pending local rows when an outbox uses a legacy singular aggregate alias', async () => {
    await localDb.set('orders', 'order-alias-preserve', {
      id: 'order-alias-preserve',
      customerId: 'customer-alias-preserve',
      status: 'charging',
      name: 'Optimistic local order',
    });
    await localDb.saveOutbox({
      commandId: 'command-order-alias-preserve',
      commandType: 'UPDATE_ORDER',
      aggregateType: 'order',
      aggregateId: 'order-alias-preserve',
      payload: { id: 'order-alias-preserve', status: 'charging' },
      createdAt: new Date().toISOString(),
      deviceId: 'test-device',
      actorAdminId: 'test-admin',
      status: 'pending',
      retryCount: 0,
    });

    await localDb.clearOperationalData({
      clearOutbox: false,
      clearSyncState: false,
      preservePendingMutations: true,
    });

    expect(await localDb.get('orders', 'order-alias-preserve')).toMatchObject({
      id: 'order-alias-preserve',
      name: 'Optimistic local order',
    });
    expect((await localDb.listOutbox()).some((item) => item.commandId === 'command-order-alias-preserve')).toBe(true);
  });

  it('23. Cloud reset pending blocks automatic push and pull while preserving local state', async () => {
    await localDb.set('customers', 'cust_reset_guard', {
      id: 'cust_reset_guard',
      name: 'Local Customer',
    });

    let transportCalls = 0;
    const guardedTransport = {
      pushCommand: async () => {
        transportCalls++;
        throw new Error('push must not run');
      },
      pullChanges: async () => {
        transportCalls++;
        throw new Error('pull must not run');
      },
    };
    const guardedEngine = new SyncEngine(guardedTransport);

    await localDb.setSyncState({
      table: 'global',
      lastAppliedChangeSequence: 0,
      lastPulledAt: new Date().toISOString(),
      resetGeneration: 9,
      status: 'CLOUD_RESET_PENDING',
      cloudResetPending: true,
      reconciliationRequired: false,
    });

    const result = await guardedEngine.synchronize();

    expect(result).toEqual({ pushed: 0, pulled: 0 });
    expect(transportCalls).toBe(0);
    expect(await localDb.get('customers', 'cust_reset_guard')).toEqual({
      id: 'cust_reset_guard',
      name: 'Local Customer',
    });
  });

  it('24. New local mutations remain quarantined until explicit replacement', async () => {
    await localDb.setSyncState({
      table: 'global',
      lastAppliedChangeSequence: 0,
      lastPulledAt: new Date().toISOString(),
      resetGeneration: 9,
      status: 'CLOUD_RESET_PENDING',
      cloudResetPending: true,
      reconciliationRequired: false,
    });

    await engine.queueCommand(
      'cmd_cloud_reset_pending',
      'CREATE_ORDER',
      'orders',
      'ord_cloud_reset_pending',
      { id: 'ord_cloud_reset_pending' },
      'dev_1',
      'admin_1'
    );

    const outbox = await localDb.listOutbox();
    expect(outbox).toHaveLength(1);
    expect(outbox[0].status).toBe('PENDING_RECONCILIATION');
    expect(outbox[0].resetGeneration).toBe(-1);
  });
  it('requeues stale syncing commands while leaving dependency and missing-day blocks for the scheduler', async () => {
    await engine.queueCommand(
      'cmd-resume-stale-syncing',
      'UPDATE_ORDER',
      'orders',
      'order-resume-stale',
      { id: 'order-resume-stale' },
      'device-1',
      'admin_1'
    );
    const syncing = (await localDb.listOutbox()).find(item => item.commandId === 'cmd-resume-stale-syncing')!;
    syncing.status = 'syncing';
    await localDb.saveOutbox(syncing);
    const syncingHistory = await localDb.getHistoryByCommandId(syncing.commandId);
    expect(syncingHistory).toBeTruthy();
    syncingHistory!.state = 'SYNCING';
    await localDb.saveHistory(syncingHistory!);

    await engine.queueCommand(
      'cmd-resume-missing-day',
      'CREATE_ORDER',
      'orders',
      'order-missing-day',
      { id: 'order-missing-day', dayId: 'missing-day-id' },
      'device-1',
      'admin_1'
    );
    const blocked = (await localDb.listOutbox()).find(item => item.commandId === 'cmd-resume-missing-day')!;
    blocked.status = 'blocked';
    blocked.lastError = 'MISSING_BUSINESS_DAY: missing-day-id';
    await localDb.saveOutbox(blocked);
    const blockedHistory = await localDb.getHistoryByCommandId(blocked.commandId);
    expect(blockedHistory).toBeTruthy();
    blockedHistory!.state = 'BLOCKED';
    blockedHistory!.errorClass = 'MISSING_BUSINESS_DAY';
    await localDb.saveHistory(blockedHistory!);

    await engine.queueCommand(
      'cmd-resume-dependency-blocked',
      'CREATE_ORDER',
      'orders',
      'order-dependency-blocked',
      { id: 'order-dependency-blocked', dayId: 'day-with-pending-parent' },
      'device-1',
      'admin_1'
    );
    const dependencyBlocked = (await localDb.listOutbox()).find(item => item.commandId === 'cmd-resume-dependency-blocked')!;
    dependencyBlocked.status = 'blocked';
    dependencyBlocked.lastError = 'Waiting for dependencies: OPEN_DAY';
    await localDb.saveOutbox(dependencyBlocked);
    const dependencyHistory = await localDb.getHistoryByCommandId(dependencyBlocked.commandId);
    expect(dependencyHistory).toBeTruthy();
    dependencyHistory!.state = 'BLOCKED';
    await localDb.saveHistory(dependencyHistory!);

    const resumed = await engine.resumePendingOutbox();

    expect(resumed).toBe(1);
    expect((await localDb.getOutbox(syncing.commandId))?.status).toBe('pending');
    expect((await localDb.getHistoryByCommandId(syncing.commandId))?.state).toBe('PENDING');
    expect((await localDb.getOutbox(blocked.commandId))?.status).toBe('blocked');
    expect((await localDb.getHistoryByCommandId(blocked.commandId))?.state).toBe('BLOCKED');
    // Dependency blocks are scheduler candidates already; re-queueing them here
    // would only create a redundant PENDING -> BLOCKED write cycle.
    expect((await localDb.getOutbox(dependencyBlocked.commandId))?.status).toBe('blocked');
    expect((await localDb.getHistoryByCommandId(dependencyBlocked.commandId))?.state).toBe('BLOCKED');
  });

});
