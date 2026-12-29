import { describe, expect, it } from 'vitest';
import { localDb } from '../infrastructure/localDb/localDb';
import { MockServerSyncTransport, SyncEngine } from '../infrastructure/sync/syncEngine';

describe('safe sync engine cleanup primitives', () => {
  it('resets only in-memory runtime diagnostics while idle', () => {
    const engine = new SyncEngine(new MockServerSyncTransport());
    const internals = engine as any;
    internals.diagnosticStage = 'rpc.push';
    internals.diagnosticCommandId = 'cleanup-test-command';
    internals.diagnosticStageStartedAt = Date.now() - 1000;
    internals.diagnosticLastProgressAt = Date.now() - 500;

    engine.resetRuntimeDiagnosticsWhenIdle();

    expect(engine.getDiagnostics()).toEqual({
      isSyncing: false,
      stage: 'idle',
      commandId: null,
      stageAgeMs: null,
      lastProgressAt: null,
    });
  });

  it('refuses to reset runtime diagnostics while a sync is active', () => {
    const engine = new SyncEngine(new MockServerSyncTransport());
    (engine as any).isSyncing = true;
    expect(() => engine.resetRuntimeDiagnosticsWhenIdle()).toThrow('SYNC_ENGINE_BUSY');
  });

  it('removes only server-accepted Outbox commands with a processed timestamp', async () => {
    const commandId = 'cleanup-accepted-outbox-command';
    await localDb.saveOutbox({
      commandId,
      commandType: 'CREATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'cleanup-accepted-order',
      payload: {},
      createdAt: new Date().toISOString(),
      deviceId: 'cleanup-test-device',
      actorAdminId: 'cleanup-test-admin',
      status: 'accepted',
      serverProcessedAt: new Date().toISOString(),
      retryCount: 0,
    });

    await localDb.deleteVerifiedAcceptedOutbox([commandId]);
    expect(await localDb.getOutbox(commandId)).toBeNull();
  });

  it('refuses to delete an Outbox command without server acceptance proof', async () => {
    const commandId = 'cleanup-unverified-outbox-command';
    await localDb.saveOutbox({
      commandId,
      commandType: 'CREATE_PAYMENT',
      aggregateType: 'payments',
      aggregateId: 'cleanup-payment',
      payload: {},
      createdAt: new Date().toISOString(),
      deviceId: 'cleanup-test-device',
      actorAdminId: 'cleanup-test-admin',
      status: 'blocked',
      retryCount: 0,
    });

    await expect(localDb.deleteVerifiedAcceptedOutbox([commandId])).rejects.toThrow('OUTBOX_COMMAND_NOT_VERIFIED_ACCEPTED');
    expect((await localDb.getOutbox(commandId))?.status).toBe('blocked');
    await localDb.deleteOutbox(commandId);
  });

  it('clears history only after the IndexedDB transaction completes', async () => {
    const commandId = 'cleanup-history-test-command';
    await localDb.saveHistory({
      historyId: commandId,
      commandId,
      commandType: 'CREATE_ORDER',
      entityType: 'orders',
      entityId: 'cleanup-history-test-order',
      state: 'SUCCEEDED',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      attemptCount: 1,
    });

    await localDb.clearSyncHistory();

    expect(await localDb.getHistoryByCommandId(commandId)).toBeNull();
  });
  it('archives all active engine records before reset and preserves domain data and sync checkpoints', async () => {
    const commandId = 'cleanup-archive-outbox-command';
    const customerId = 'cleanup-archive-customer';
    const now = new Date().toISOString();
    await localDb.saveOutbox({
      commandId, commandType: 'CREATE_ORDER', aggregateType: 'orders',
      aggregateId: 'cleanup-archive-order', payload: { orderNumber: 991 },
      createdAt: now, deviceId: 'cleanup-test-device', actorAdminId: 'cleanup-test-admin',
      status: 'blocked', retryCount: 2, lastError: 'offline',
    });
    await localDb.set('customers', customerId, { id: customerId, name: 'Archive preservation test' });
    await localDb.setSyncState({
      table: 'global', lastAppliedChangeSequence: 321, lastPulledAt: now,
      resetGeneration: 7, status: 'READY', reconciliationRequired: false,
    });
    await localDb.saveMutationSnapshot({
      commandId, createdAt: now, records: [{ table: 'orders', id: 'cleanup-archive-order', existed: false }],
    });
    await localDb.saveOverlay({
      commandId, mutationKey: 'cleanup-archive-mutation', entityType: 'orders',
      entityId: 'cleanup-archive-order', operation: 'CREATE', sequence: 1, createdAt: now, status: 'PENDING',
    } as any);
    const archiveId = 'cleanup-archive-test-' + Date.now();
    const diagnostics = [{ recordedAt: now, event: { type: 'command_failed', commandId } }];
    const archive = await localDb.captureSyncEngineRecoveryArchive(archiveId, diagnostics);
    await localDb.saveSyncEngineRecoveryArchive(archive);
    const persisted = await localDb.getSyncEngineRecoveryArchive(archiveId);
    expect(persisted?.counts).toEqual({
      outbox: 1, syncHistory: 0, syncState: 1, mutationSnapshots: 1,
      optimisticOverlays: 1, diagnosticJournal: 1,
    });
    await localDb.clearSyncEngineActiveStateAfterArchive(archiveId);
    expect(await localDb.getOutbox(commandId)).toBeNull();
    expect(await localDb.listMutationSnapshots()).toHaveLength(0);
    expect(await localDb.listOverlays()).toHaveLength(0);
    expect(await localDb.get('customers', customerId)).toEqual({ id: customerId, name: 'Archive preservation test' });
    const checkpoint = await localDb.getSyncState('global');
    expect(checkpoint?.lastAppliedChangeSequence).toBe(321);
    expect(checkpoint?.resetGeneration).toBe(7);
    expect((await localDb.getSyncEngineRecoveryArchive(archiveId))?.outbox[0]?.commandId).toBe(commandId);
    await localDb.delete('customers', customerId);
  });

});
