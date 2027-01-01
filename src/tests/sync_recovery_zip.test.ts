import { describe, expect, it } from 'vitest';
import { createSyncRecoveryZip } from '../infrastructure/sync/syncRecoveryZip';
import type { SyncEngineRecoveryArchive } from '../infrastructure/localDb/localDb';

describe('portable sync recovery ZIP', () => {
  it('creates a valid ZIP container with every recovery section', async () => {
    const archive: SyncEngineRecoveryArchive = {
      archiveId: 'zip-test-archive',
      createdAt: '2027-01-01T12:00:00.000Z',
      schemaVersion: 1,
      outbox: [{ commandId: 'cmd-1', commandType: 'CREATE_ORDER', aggregateType: 'orders', aggregateId: 'order-1', payload: { id: 'order-1' }, createdAt: '2027-01-01T11:00:00.000Z', deviceId: 'device-1', actorAdminId: 'admin-1', status: 'blocked', retryCount: 2 }],
      syncHistory: [],
      syncState: [{ table: 'global', lastAppliedChangeSequence: 91, lastPulledAt: '2027-01-01T11:00:00.000Z', resetGeneration: 4, status: 'STALE' }],
      mutationSnapshots: [],
      optimisticOverlays: [],
      customerRepairQueue: [{ id: 'customer-1', reason: 'repair' }],
      diagnosticJournal: [{ recordedAt: '2027-01-01T11:00:00.000Z', event: { type: 'command_failed', commandId: 'cmd-1' } }],
      counts: { outbox: 1, syncHistory: 0, syncState: 1, mutationSnapshots: 0, optimisticOverlays: 0, customerRepairQueue: 1, diagnosticJournal: 1 },
    };

    const zip = createSyncRecoveryZip(archive);
    const bytes = new Uint8Array(await zip.arrayBuffer());
    expect(zip.type).toBe('application/zip');
    expect(bytes.slice(0, 4)).toEqual(new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
    expect(bytes.slice(-22, -18)).toEqual(new Uint8Array([0x50, 0x4b, 0x05, 0x06]));
    const directory = new TextDecoder().decode(bytes);
    for (const name of [
      'manifest.json',
      'outbox.json',
      'sync-history.json',
      'sync-state-checkpoints.json',
      'mutation-snapshots.json',
      'optimistic-overlays.json',
      'customer-repair-queue.json',
      'diagnostic-journal.json',
    ]) expect(directory).toContain(name);
    expect(directory).toContain('zip-test-archive');
    expect(directory).toContain('customer-1');
  });
});
