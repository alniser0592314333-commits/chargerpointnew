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
});
