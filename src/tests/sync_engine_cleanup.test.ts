import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { IndexedDBLocalDatabase, localDb, type OutboxRecord } from '../infrastructure/localDb/localDb';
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
      detail: null,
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
    const testDb = new IndexedDBLocalDatabase();
    const databaseName = 'SyncEngineCleanupTest-' + Date.now();
    (testDb as any).dbName = databaseName;
    (testDb as any).isBrowser = true;
    await testDb.init();
    const commandId = 'cleanup-archive-outbox-command';
    const customerId = 'cleanup-archive-customer';
    const now = new Date().toISOString();
    await testDb.saveOutbox({
      commandId, commandType: 'CREATE_ORDER', aggregateType: 'orders',
      aggregateId: 'cleanup-archive-order', payload: { orderNumber: 991 },
      createdAt: now, deviceId: 'cleanup-test-device', actorAdminId: 'cleanup-test-admin',
      status: 'blocked', retryCount: 2, lastError: 'offline',
    });
    await testDb.set('customers', customerId, { id: customerId, name: 'Archive preservation test' });
    await testDb.setSyncState({
      table: 'global', lastAppliedChangeSequence: 321, lastPulledAt: now,
      resetGeneration: 7, status: 'STALE', reconciliationRequired: false,
    });
    await testDb.set('customerRepairQueue', 'cleanup-repair-customer', {
      id: 'cleanup-repair-customer', reason: 'malformed-local-row',
    });
    await testDb.saveMutationSnapshot({
      commandId, createdAt: now, records: [{ table: 'orders', id: 'cleanup-archive-order', existed: false }],
    });
    await testDb.saveOverlay({
      commandId, mutationKey: 'cleanup-archive-mutation', entityType: 'orders',
      entityId: 'cleanup-archive-order', operation: 'CREATE', sequence: 1, createdAt: now, status: 'PENDING',
    } as any);
    const archiveId = 'cleanup-archive-test-' + Date.now();
    const diagnostics = [{ recordedAt: now, event: { type: 'command_failed', commandId } }];
    const archive = await testDb.captureSyncEngineRecoveryArchive(archiveId, diagnostics);
    await testDb.saveSyncEngineRecoveryArchive(archive);
    const persisted = await testDb.getSyncEngineRecoveryArchive(archiveId);
    expect(persisted?.counts).toEqual({
      outbox: 1, syncHistory: 0, syncState: 1, mutationSnapshots: 1,
      optimisticOverlays: 1, customerRepairQueue: 1, diagnosticJournal: 1,
    });
    await testDb.clearSyncEngineActiveStateAfterArchive(archiveId);
    expect(await testDb.getOutbox(commandId)).toBeNull();
    expect(await testDb.listMutationSnapshots()).toHaveLength(0);
    expect(await testDb.listOverlays()).toHaveLength(0);
    expect(await testDb.list('customerRepairQueue')).toHaveLength(0);
    expect(await testDb.get('customers', customerId)).toEqual({ id: customerId, name: 'Archive preservation test' });
    const checkpoint = await testDb.getSyncState('global');
    expect(checkpoint?.lastAppliedChangeSequence).toBe(321);
    expect(checkpoint?.resetGeneration).toBe(7);
    expect(checkpoint?.status).toBe('READY');
    expect((await testDb.getSyncEngineRecoveryArchive(archiveId))?.customerRepairQueue).toHaveLength(1);
    expect((await testDb.getSyncEngineRecoveryArchive(archiveId))?.outbox[0]?.commandId).toBe(commandId);
    (testDb as any).db?.close();
    await new Promise<void>(resolve => { const request = indexedDB.deleteDatabase(databaseName); request.onsuccess = () => resolve(); request.onerror = () => resolve(); request.onblocked = () => resolve(); });
  });


  it('does not archive a synthesized in-memory global checkpoint as if it were persisted', async () => {
    const testDb = new IndexedDBLocalDatabase();
    const databaseName = 'SyncEngineSyntheticCheckpointCleanupTest-' + Date.now();
    (testDb as any).dbName = databaseName;
    (testDb as any).isBrowser = true;
    await testDb.init();

    // The cleanup page's initial inspect() calls getSyncState('global').
    // When no durable row exists, that API synthesizes a memory-only default.
    const inspected = await testDb.getSyncState('global');
    expect(inspected?.status).toBe('RECONCILIATION_REQUIRED');

    const archive = await testDb.captureSyncEngineRecoveryArchive('synthetic-checkpoint-archive-' + Date.now(), []);
    expect(archive.syncState).toHaveLength(0);
    expect(archive.counts.syncState).toBe(0);

    // The durable archive and the physical transaction now agree; no false
    // SYNC_ENGINE_CHANGED_AFTER_ARCHIVE should be raised.
    await expect(testDb.clearSyncEngineActiveStateAfterArchive(archive)).resolves.toBeUndefined();
    const durableStates = await new Promise<unknown[]>((resolve, reject) => {
      const db = (testDb as any).db as IDBDatabase;
      const tx = db.transaction('syncState', 'readonly');
      const request = tx.objectStore('syncState').getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error);
    });
    expect(durableStates).toHaveLength(0);

    (testDb as any).db?.close();
    await new Promise<void>(resolve => {
      const request = indexedDB.deleteDatabase(databaseName);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  });

  it('aborts reset when another tab adds an Outbox command after the ZIP snapshot', async () => {
    const testDb = new IndexedDBLocalDatabase();
    const databaseName = 'SyncEngineCrossTabCleanupTest-' + Date.now();
    (testDb as any).dbName = databaseName;
    (testDb as any).isBrowser = true;
    await testDb.init();
    const now = new Date().toISOString();
    await testDb.saveOutbox({
      commandId: 'cross-tab-original-command',
      commandType: 'CREATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'cross-tab-order-1',
      payload: { id: 'cross-tab-order-1' },
      createdAt: now,
      deviceId: 'cleanup-test-device',
      actorAdminId: 'cleanup-test-admin',
      status: 'blocked',
      retryCount: 1,
    });
    const archive = await testDb.captureSyncEngineRecoveryArchive('cross-tab-archive-' + Date.now(), []);
    await testDb.saveSyncEngineRecoveryArchive(archive);

    // Simulate a second tab writing directly to the shared IndexedDB after
    // archive creation without updating this tab's in-memory cache.
    const db = (testDb as any).db as IDBDatabase;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('outbox', 'readwrite');
      tx.objectStore('outbox').put({
        commandId: 'cross-tab-new-command',
        commandType: 'CREATE_ORDER',
        aggregateType: 'orders',
        aggregateId: 'cross-tab-order-2',
        payload: { id: 'cross-tab-order-2' },
        createdAt: now,
        deviceId: 'other-tab-device',
        actorAdminId: 'cleanup-test-admin',
        status: 'pending',
        retryCount: 0,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });

    await expect(testDb.clearSyncEngineActiveStateAfterArchive(archive))
      .rejects.toThrow('SYNC_ENGINE_CHANGED_AFTER_ARCHIVE: sections=outbox');
    const actual = await new Promise<OutboxRecord[]>((resolve, reject) => {
      const tx = db.transaction('outbox', 'readonly');
      const request = tx.objectStore('outbox').getAll();
      request.onsuccess = () => resolve(request.result as OutboxRecord[]);
      request.onerror = () => reject(request.error);
    });
    expect(actual.map(item => item.commandId).sort()).toEqual([
      'cross-tab-new-command',
      'cross-tab-original-command',
    ]);
    (testDb as any).db?.close();
    await new Promise<void>(resolve => {
      const request = indexedDB.deleteDatabase(databaseName);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  });

  it('updates in-memory progress detail without resetting the phase start time', () => {
    const engine = new SyncEngine(new MockServerSyncTransport());
    const internals = engine as any;
    internals.diagnosticStageStartedAt = Date.now() - 1000;
    (engine as any).updateDiagnosticProgress('outbox.schedule_dependencies.dependency.start', 'command-1', 'candidate=1/4 | dependencyIndex=2/3');
    const diagnostics = engine.getDiagnostics();
    expect(diagnostics.stage).toBe('outbox.schedule_dependencies.dependency.start');
    expect(diagnostics.commandId).toBe('command-1');
    expect(diagnostics.detail).toContain('dependencyIndex=2/3');
    expect(diagnostics.stageAgeMs).toBeGreaterThanOrEqual(900);
  });
});
