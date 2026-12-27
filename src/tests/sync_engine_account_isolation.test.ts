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

  it('does not push any saved-account command when there is no active admin session', async () => {
    const commandA = makeCommand('command-a', 'admin-a');
    await localDb.saveOutbox(commandA);
    await localDb.saveHistory(makeHistory(commandA));
    setActiveAdmin(null);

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

    await new SyncEngine(transport).synchronize();
    expect(sent).toEqual([]);
    expect(await localDb.getOutbox('command-a')).toMatchObject({ status: 'pending' });
  });
});
