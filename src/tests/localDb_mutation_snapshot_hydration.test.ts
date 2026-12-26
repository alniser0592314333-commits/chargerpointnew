import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IndexedDBLocalDatabase } from '../infrastructure/localDb/localDb';

describe('IndexedDB mutation snapshot hydration', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('preserves snapshots and optimistic overlays for blocked commands across an app restart', async () => {
    vi.stubGlobal('window', {});
    const databaseName = 'mutation-snapshot-hydration-regression';

    const firstSession = new IndexedDBLocalDatabase();
    (firstSession as any).dbName = databaseName;
    await firstSession.init();

    await firstSession.saveOutbox({
      commandId: 'blocked-order-command',
      commandType: 'CREATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'order-1',
      payload: { id: 'order-1', dayId: 'missing-day' },
      createdAt: '2026-12-26T10:00:00.000Z',
      deviceId: 'device-1',
      actorAdminId: 'admin-1',
      status: 'blocked',
      retryCount: 1,
      lastError: 'MISSING_BUSINESS_DAY: missing-day',
    });
    await firstSession.saveMutationSnapshot({
      commandId: 'blocked-order-command',
      mutationKey: 'order:order-1',
      createdAt: '2026-12-26T10:00:00.000Z',
      records: [{ table: 'orders', id: 'order-1', existed: false, data: null }],
      items: [{ table: 'orders', id: 'order-1', existed: false, previousRecord: null }],
    });
    await firstSession.saveOverlay({
      commandId: 'blocked-order-command',
      mutationKey: 'order:order-1',
      entityType: 'orders',
      entityId: 'order-1',
      operation: 'CREATE',
      entityPayload: { id: 'order-1', dayId: 'missing-day' },
      sequence: 1,
      createdAt: '2026-12-26T10:00:00.000Z',
      status: 'PENDING',
    });

    // This orphan snapshot has no matching Outbox command and should be pruned.
    await firstSession.saveMutationSnapshot({
      commandId: 'orphaned-command',
      createdAt: '2026-12-26T10:01:00.000Z',
      records: [],
      items: [],
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    (firstSession as any).db?.close();

    const restartedSession = new IndexedDBLocalDatabase();
    (restartedSession as any).dbName = databaseName;
    await restartedSession.init();

    expect((await restartedSession.listOutbox()).map(command => command.commandId))
      .toContain('blocked-order-command');
    expect(await restartedSession.getMutationSnapshot('blocked-order-command'))
      .toMatchObject({ commandId: 'blocked-order-command', mutationKey: 'order:order-1' });
    expect(await restartedSession.getOverlay('blocked-order-command'))
      .toMatchObject({ entityId: 'order-1', status: 'PENDING' });
    expect(await restartedSession.getMutationSnapshot('orphaned-command')).toBeNull();

    (restartedSession as any).db?.close();
  });
});
