import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IndexedDBLocalDatabase } from '../infrastructure/localDb/localDb';

describe('IndexedDB mutation snapshot hydration', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('preserves snapshots and optimistic overlays, including orphan evidence, across an app restart', async () => {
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

    // Orphan snapshots are retained as recovery evidence; hydration is read-only.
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
    expect(await restartedSession.getMutationSnapshot('orphaned-command'))
      .toMatchObject({ commandId: 'orphaned-command' });

    (restartedSession as any).db?.close();
  });

  it('restores optimistic overlays together with pending rows and snapshots during an operational reset', async () => {
    vi.stubGlobal('window', {});
    const databaseName = 'pending-overlay-reset-regression';
    const database = new IndexedDBLocalDatabase();
    (database as any).dbName = databaseName;
    await database.init();

    await database.set('orders', 'order-preserved', {
      id: 'order-preserved',
      dayId: 'day-1',
      customerId: 'customer-1',
      status: 'pending',
    });
    await database.saveOutbox({
      commandId: 'pending-order-command',
      commandType: 'CREATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'order-preserved',
      payload: { id: 'order-preserved', dayId: 'day-1' },
      createdAt: '2026-12-26T10:00:00.000Z',
      deviceId: 'device-1',
      actorAdminId: 'admin-1',
      status: 'pending',
      retryCount: 0,
    });
    await database.saveMutationSnapshot({
      commandId: 'pending-order-command',
      mutationKey: 'order:order-preserved',
      createdAt: '2026-12-26T10:00:00.000Z',
      records: [{ table: 'orders', id: 'order-preserved', existed: false, data: null }],
      items: [{ table: 'orders', id: 'order-preserved', existed: false, previousRecord: null }],
    });
    await database.saveOverlay({
      commandId: 'pending-order-command',
      mutationKey: 'order:order-preserved',
      entityType: 'orders',
      entityId: 'order-preserved',
      operation: 'CREATE',
      entityPayload: { id: 'order-preserved', dayId: 'day-1' },
      sequence: 1,
      createdAt: '2026-12-26T10:00:00.000Z',
      status: 'PENDING',
    });

    await database.clearOperationalData({ preservePendingMutations: true });

    expect(await database.get('orders', 'order-preserved')).toMatchObject({
      id: 'order-preserved',
      dayId: 'day-1',
    });
    expect(await database.getMutationSnapshot('pending-order-command'))
      .toMatchObject({ commandId: 'pending-order-command' });
    expect(await database.getOverlay('pending-order-command'))
      .toMatchObject({ entityId: 'order-preserved', status: 'PENDING' });

    (database as any).db?.close();
  });

  it('does not clone unrelated operational tables for an Outbox/history-only transaction', async () => {
    const database = new IndexedDBLocalDatabase();
    (database as any).isBrowser = false;
    const fallback = (database as any).memoryFallback as Map<string, Map<string, unknown>>;
    fallback.set('orders', new Map([['order-1', { id: 'order-1', unsupported: () => 'not cloneable' }]]));

    await expect(database.runTransaction(['outbox', 'syncHistory'], 'readwrite', tx => {
      database.saveOutboxWithTx(tx, {
        commandId: 'command-1', commandType: 'UPDATE_ORDER', aggregateType: 'orders',
        aggregateId: 'order-1', payload: { id: 'order-1' },
        createdAt: '2026-12-31T10:00:00.000Z', deviceId: 'device-1',
        actorAdminId: 'admin-1', status: 'pending', retryCount: 0,
      });
    })).resolves.toBeUndefined();

    expect(await database.getOutbox('command-1')).toMatchObject({ commandId: 'command-1', status: 'pending' });
    expect(fallback.get('orders')?.has('order-1')).toBe(true);
  });

  it('still rolls back a touched Outbox store when its transaction aborts', async () => {
    const database = new IndexedDBLocalDatabase();
    (database as any).isBrowser = false;
    const existing = {
      commandId: 'rollback-command', commandType: 'UPDATE_ORDER', aggregateType: 'orders',
      aggregateId: 'order-1', payload: { id: 'order-1' },
      createdAt: '2026-12-31T10:00:00.000Z', deviceId: 'device-1',
      actorAdminId: 'admin-1', status: 'pending' as const, retryCount: 0,
    };
    await database.runTransaction(['outbox', 'syncHistory'], 'readwrite', tx => {
      database.saveOutboxWithTx(tx, existing);
    });
    await expect(database.runTransaction(['outbox', 'syncHistory'], 'readwrite', tx => {
      database.saveOutboxWithTx(tx, { ...existing, status: 'accepted' });
      throw new Error('SIMULATED_ABORT');
    })).rejects.toThrow('SIMULATED_ABORT');
    expect(await database.getOutbox('rollback-command')).toMatchObject({ status: 'pending' });
  });
  it('clears the customer repair queue through both operational cleanup paths', async () => {
    vi.stubGlobal('window', {});
    const database = new IndexedDBLocalDatabase();
    (database as any).dbName = 'customer-repair-queue-cleanup';
    await database.init();

    await database.set('customerRepairQueue', 'customer-1', {
      id: 'customer-1',
      queuedAt: '2027-01-01T10:00:00.000Z',
      changeVersion: 2,
    });
    expect(await database.list('customerRepairQueue')).toHaveLength(1);

    await database.clearOperationalData();
    expect(await database.list('customerRepairQueue')).toHaveLength(0);

    await database.set('customerRepairQueue', 'customer-2', {
      id: 'customer-2',
      queuedAt: '2027-01-01T10:01:00.000Z',
      changeVersion: 3,
    });
    await database.runTransaction(['kvStore'], 'readwrite', (tx) => {
      database.clearOperationalTablesWithTx(tx);
    });
    expect(await database.list('customerRepairQueue')).toHaveLength(0);

    (database as any).db?.close();
  });

  it('closes its connection on versionchange so a newer tab can upgrade the database', async () => {
    vi.stubGlobal('window', {});
    const databaseName = 'indexeddb-versionchange-lifecycle';
    const firstSession = new IndexedDBLocalDatabase();
    (firstSession as any).dbName = databaseName;
    await firstSession.init();
    expect((firstSession as any).db).not.toBeNull();

    const upgradedDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 7);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    expect((firstSession as any).db).toBeNull();
    expect((firstSession as any).isHydrated).toBe(false);
    upgradedDb.close();
  });

  it('rejects hydration failures instead of reporting a hydrated memory-only database', async () => {
    vi.stubGlobal('window', {});
    const database = new IndexedDBLocalDatabase();
    (database as any).dbName = 'indexeddb-hydration-failure';
    vi.spyOn(database as any, 'hydrateFromIndexedDB').mockRejectedValue(new Error('SIMULATED_READ_FAILURE'));

    await expect(database.init()).rejects.toThrow('SIMULATED_READ_FAILURE');
    expect((database as any).isHydrated).toBe(false);
    expect((database as any).db).toBeNull();
    expect((database as any).hydrationPromise).toBeNull();
  });

  it('rejects async transaction callbacks and rolls back their in-memory writes', async () => {
    vi.stubGlobal('window', {});
    const database = new IndexedDBLocalDatabase();
    (database as any).dbName = 'indexeddb-async-transaction-rejected';
    await database.init();

    const record = {
      commandId: 'async-command',
      commandType: 'CREATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'order-async',
      payload: { id: 'order-async' },
      createdAt: '2026-12-31T10:00:00.000Z',
      deviceId: 'device-1',
      actorAdminId: 'admin-1',
      status: 'pending' as const,
      retryCount: 0,
    };
    const unsafeAsyncWork = (async (tx: IDBTransaction) => {
      database.saveOutboxWithTx(tx, record);
      await Promise.resolve();
      database.saveHistoryWithTx(tx, {
        historyId: 'async-command',
        commandId: 'async-command',
        commandType: 'CREATE_ORDER',
        entityType: 'orders',
        entityId: 'order-async',
        state: 'READY',
        createdAt: record.createdAt,
        updatedAt: record.createdAt,
        attemptCount: 0,
      });
    }) as any;

    await expect(database.runTransaction(['outbox', 'syncHistory'], 'readwrite', unsafeAsyncWork))
      .rejects.toThrow('LOCAL_DB_ASYNC_TRANSACTION_CALLBACK_UNSUPPORTED');
    await Promise.resolve();
    await Promise.resolve();
    expect(await database.getOutbox('async-command')).toBeNull();
    expect(await database.getHistory('async-command')).toBeNull();
    (database as any).db?.close();
  });

  it('fails closed when a requested IndexedDB object store does not exist', async () => {
    vi.stubGlobal('window', {});
    const database = new IndexedDBLocalDatabase();
    (database as any).dbName = 'indexeddb-missing-required-store';
    await database.init();

    await expect(database.runTransaction(['missingRequiredStore'] as any, 'readwrite', () => undefined))
      .rejects.toThrow('LOCAL_DB_REQUIRED_STORE_MISSING');
    (database as any).db?.close();
  });

  it('surfaces a blocked schema upgrade and closes a late connection', async () => {
    vi.stubGlobal('window', {});
    const databaseName = 'indexeddb-blocked-upgrade';
    const blockerDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 6);
      request.onupgradeneeded = () => request.result.createObjectStore('marker');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    const fakeRequest: any = { result: blockerDb, error: null };
    vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      queueMicrotask(() => fakeRequest.onblocked?.({} as Event));
      queueMicrotask(() => fakeRequest.onsuccess?.({} as Event));
      return fakeRequest as IDBOpenDBRequest;
    });

    const waitingSession = new IndexedDBLocalDatabase();
    (waitingSession as any).dbName = databaseName;
    (waitingSession as any).dbVersion = 7;
    await expect(waitingSession.init()).rejects.toThrow('LOCAL_DB_UPGRADE_BLOCKED');
    await Promise.resolve();
    expect((waitingSession as any).isHydrated).toBe(false);
    expect((waitingSession as any).db).toBeNull();
    expect(() => blockerDb.transaction('marker', 'readonly')).toThrow();
  });
});
