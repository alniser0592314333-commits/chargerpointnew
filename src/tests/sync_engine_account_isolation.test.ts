import { beforeEach, describe, expect, it } from 'vitest';
import { localDb, OutboxRecord, SyncHistoryRecord } from '../infrastructure/localDb/localDb';
import { SyncCommandRequest, SyncCommandResponse, SyncEngine, SyncPullResponse } from '../infrastructure/sync/syncEngine';
import { initializeCanonicalSyncState, setTestAppAuthSession } from './utils/testSetup';

const setActiveAdmin = (adminId: string | null) => {
  if (!adminId) {
    localStorage.removeItem('app_auth_session');
    return;
  }
  const current = JSON.parse(localStorage.getItem('app_auth_session') || '{}');
  localStorage.setItem('app_auth_session', JSON.stringify({ ...current, userId: adminId }));
};

const makeCommand = (commandId: string, actorAdminId: string): OutboxRecord => ({
  commandId,
  commandType: 'TEST_SYNC_COMMAND',
  aggregateType: 'test_entities',
  aggregateId: 'entity-' + actorAdminId,
  payload: { id: 'entity-' + actorAdminId },
  actorAdminId,
  deviceId: 'device-' + actorAdminId,
  status: 'pending',
  retryCount: 0,
  resetGeneration: 1,
  createdAt: '2026-12-27T10:00:00.000Z',
} as OutboxRecord);

const makeHistory = (command: OutboxRecord): SyncHistoryRecord => ({
  historyId: command.commandId,
  commandId: command.commandId,
  commandType: command.commandType,
  entityType: command.aggregateType,
  entityId: command.aggregateId,
  state: 'PENDING',
  createdAt: command.createdAt,
  updatedAt: command.createdAt,
  attemptCount: 0,
});

describe('sync engine active-account isolation', () => {
  beforeEach(async () => {
    await localDb.clear();
    await initializeCanonicalSyncState();
    setTestAppAuthSession();
    setActiveAdmin('admin-a');
    await localDb.setSyncState({
      table: 'global',
      lastAppliedChangeSequence: 0,
      lastPulledAt: '2026-12-27T10:00:00.000Z',
      resetGeneration: 1,
      status: 'READY',
    });
  });

  it('pushes only the active account commands and leaves other accounts untouched', async () => {
    const commandA = makeCommand('command-a', 'admin-a');
    const commandB = makeCommand('command-b', 'admin-b');
    await localDb.saveOutbox(commandA);
    await localDb.saveOutbox(commandB);
    await localDb.saveHistory(makeHistory(commandA));
    await localDb.saveHistory(makeHistory(commandB));

    const sent: string[] = [];
    const transport = {
      pushCommand: async (request: SyncCommandRequest): Promise<SyncCommandResponse> => {
        sent.push(request.commandId);
        return { success: true, rpcReached: true };
      },
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    };

    const engine = new SyncEngine(transport);
    await engine.synchronize();

    expect(sent).toEqual(['command-a']);
    expect(await localDb.getOutbox('command-b')).toMatchObject({
      status: 'pending',
      actorAdminId: 'admin-b',
    });

    setActiveAdmin('admin-b');
    await engine.synchronize();

    expect(sent).toEqual(['command-a', 'command-b']);
    expect(await localDb.getOutbox('command-b')).toMatchObject({ status: 'accepted', actorAdminId: 'admin-b' });
  });

  it('does not push or pull tenant data when there is no active admin session', async () => {
    const commandA = makeCommand('command-a', 'admin-a');
    await localDb.saveOutbox(commandA);
    await localDb.saveHistory(makeHistory(commandA));
    setActiveAdmin(null);

    const sent: string[] = [];
    let pullCount = 0;
    const transport = {
      pushCommand: async (request: SyncCommandRequest): Promise<SyncCommandResponse> => {
        sent.push(request.commandId);
        return { success: true, rpcReached: true };
      },
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => {
        pullCount++;
        return { changes: [], latestSequence: cursor, serverResetGeneration: 1 };
      },
    };

    await new SyncEngine(transport).synchronize();
    expect(sent).toEqual([]);
    expect(pullCount).toBe(0);
    expect(await localDb.getOutbox('command-a')).toMatchObject({ status: 'pending' });
  });

  it('discards an in-flight pull page if the active account changes before it can be applied', async () => {
    let pushCount = 0;
    const transport = {
      pushCommand: async (): Promise<SyncCommandResponse> => {
        pushCount++;
        return { success: true, rpcReached: true };
      },
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => {
        setActiveAdmin('admin-b');
        return { changes: [], latestSequence: cursor + 1, serverResetGeneration: 1 };
      },
    };

    const engine = new SyncEngine(transport);
    await expect(engine.synchronize()).rejects.toThrow('ACTIVE_ACCOUNT_CHANGED_DURING_SYNC');
    expect(pushCount).toBe(0);
    expect((await localDb.getSyncState('global'))?.lastAppliedChangeSequence).toBe(0);
  });

  it('keeps a server-accepted command pending with its original id if account changes during canonical day reconciliation', async () => {
    const command = {
      ...makeCommand('accepted-day-command', 'admin-a'),
      commandType: 'TEST_SYNC_COMMAND',
      aggregateType: 'test_entities',
      aggregateId: 'day-a',
      payload: { id: 'day-a' },
    } as OutboxRecord;
    await localDb.saveOutbox(command);
    await localDb.saveHistory(makeHistory(command));
    await localDb.saveOverlay({
      commandId: command.commandId,
      mutationKey: 'business-day:day-a',
      entityType: 'business_days',
      entityId: 'day-a',
      operation: 'CREATE',
      entityPayload: { id: 'day-a', businessDate: '2026-12-27' },
      sequence: await localDb.getNextSequence(),
      createdAt: new Date().toISOString(),
      status: 'PENDING',
    });

    let pushCount = 0;
    const transport = {
      pushCommand: async (): Promise<SyncCommandResponse> => {
        pushCount++;
        return { success: true, rpcReached: true };
      },
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    };
    const engine = new SyncEngine(transport);
    engine.onCommandAccepted = async () => {
      setActiveAdmin('admin-b');
      throw new Error('ACTIVE_ACCOUNT_CHANGED_DURING_DAY_RECONCILIATION');
    };

    await expect(engine.synchronize()).rejects.toThrow('ACTIVE_ACCOUNT_CHANGED_DURING_SYNC');
    const saved = await localDb.getOutbox(command.commandId);
    const history = await localDb.getHistoryByCommandId(command.commandId);
    expect(pushCount).toBe(1);
    expect(saved).toMatchObject({
      commandId: command.commandId,
      status: 'pending',
      actorAdminId: 'admin-a',
    });
    expect(saved?.lastError).toContain('ACCOUNT_CHANGED_DURING_DAY_RECONCILIATION');
    expect(history).toMatchObject({
      rpcReached: true,
      errorClass: 'ACCOUNT_SCOPE',
      state: 'PENDING',
      retryEligible: true,
    });
    expect(await localDb.getOverlay(command.commandId)).toBeTruthy();
  });

  it('preserves a server-accepted command for its owner when the account switches during the RPC', async () => {
    const command = makeCommand('accepted-before-switch', 'admin-a');
    await localDb.saveOutbox(command);
    await localDb.saveHistory(makeHistory(command));

    const processed = new Map<string, SyncCommandResponse>();
    let requestCount = 0;
    let executionCount = 0;
    const transport = {
      pushCommand: async (request: SyncCommandRequest): Promise<SyncCommandResponse> => {
        requestCount++;
        const cached = processed.get(request.commandId);
        if (cached) return cached;
        executionCount++;
        const accepted = { success: true, rpcReached: true };
        processed.set(request.commandId, accepted);
        // Simulate the user switching accounts before the response is applied locally.
        setActiveAdmin('admin-b');
        return accepted;
      },
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    };

    const engine = new SyncEngine(transport);
    await expect(engine.synchronize()).rejects.toThrow('ACTIVE_ACCOUNT_CHANGED_DURING_SYNC');

    const pending = await localDb.getOutbox(command.commandId);
    const history = await localDb.getHistoryByCommandId(command.commandId);
    expect(pending).toMatchObject({
      commandId: command.commandId,
      actorAdminId: 'admin-a',
      status: 'pending',
    });
    expect(pending?.lastError).toContain('ACCOUNT_CHANGED_AFTER_SERVER_ACCEPTANCE');
    expect(history).toMatchObject({
      rpcReached: true,
      errorClass: 'ACCOUNT_SCOPE',
      state: 'PENDING',
      retryEligible: true,
    });
    expect(requestCount).toBe(1);
    expect(executionCount).toBe(1);

    // The new account cannot replay the previous owner's command.
    await engine.synchronize();
    expect(requestCount).toBe(1);
    expect(executionCount).toBe(1);

    // The owning account replays the same idempotency key and receives the cached result.
    setActiveAdmin('admin-a');
    await engine.synchronize();
    expect(requestCount).toBe(2);
    expect(executionCount).toBe(1);
    const reconciled = await localDb.getOutbox(command.commandId);
    expect(reconciled === null || reconciled?.status === 'accepted').toBe(true);
  });

});
