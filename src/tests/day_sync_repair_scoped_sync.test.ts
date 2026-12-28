import { beforeEach, describe, expect, it } from 'vitest';
import { localDb } from '../infrastructure/localDb/localDb';
import {
  ServerSyncTransport,
  SyncCommandRequest,
  SyncCommandResponse,
  SyncEngine,
  SyncPullResponse,
} from '../infrastructure/sync/syncEngine';
import { initializeCanonicalSyncState, setTestAppAuthSession } from './utils/testSetup';

describe('Day repair scoped synchronization', () => {
  beforeEach(async () => {
    await localDb.clear();
    setTestAppAuthSession();
    await initializeCanonicalSyncState();
  });

  it('pushes only the explicitly selected day command and leaves unrelated outbox work untouched', async () => {
    const pushed: string[] = [];
    const transport: ServerSyncTransport = {
      pushCommand: async (request: SyncCommandRequest): Promise<SyncCommandResponse> => {
        pushed.push(request.commandId);
        return { success: true, serverVersion: 1, rpcReached: true };
      },
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    };
    const engine = new SyncEngine(transport);

    await engine.queueCommand('repair-open-day', 'OPEN_DAY', 'business_days', 'day-23', {
      id: 'day-23', businessDate: '2026-12-23',
    }, 'device-1', 'admin_test_session');
    await engine.queueCommand('unrelated-customer', 'UPDATE_CUSTOMER', 'customers', 'customer-2', {
      id: 'customer-2', name: 'Unrelated',
    }, 'device-1', 'admin_test_session');

    const result = await engine.synchronize(new Set(['repair-open-day']));

    expect(result.pushed).toBe(1);
    expect(pushed).toEqual(['repair-open-day']);
    expect((await localDb.getOutbox('repair-open-day'))?.status).toBe('accepted');
    expect((await localDb.getOutbox('unrelated-customer'))?.status).toBe('pending');
  });

  it('resumes only selected commands when a day-specific sync is requested', async () => {
    const transport: ServerSyncTransport = {
      pushCommand: async (): Promise<SyncCommandResponse> => ({
        success: true, serverVersion: 1, rpcReached: true,
      }),
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [], latestSequence: cursor, serverResetGeneration: 1,
      }),
    };
    const engine = new SyncEngine(transport);
    await engine.queueCommand('selected-retry', 'CREATE_ORDER', 'orders', 'order-1', {}, 'device-1', 'admin_test_session');
    await engine.queueCommand('other-retry', 'CREATE_ORDER', 'orders', 'order-2', {}, 'device-1', 'admin_test_session');

    const selected = await localDb.getOutbox('selected-retry');
    const unrelated = await localDb.getOutbox('other-retry');
    expect(selected).toBeDefined();
    expect(unrelated).toBeDefined();
    await localDb.saveOutbox({ ...selected!, status: 'syncing', lastError: 'Interrupted attempt' });
    await localDb.saveOutbox({ ...unrelated!, status: 'syncing', lastError: 'Interrupted attempt' });

    await engine.resumePendingOutbox('admin_test_session', new Set(['selected-retry']));

    expect((await localDb.getOutbox('selected-retry'))?.status).toBe('pending');
    expect((await localDb.getOutbox('other-retry'))?.status).toBe('syncing');
  });
});
