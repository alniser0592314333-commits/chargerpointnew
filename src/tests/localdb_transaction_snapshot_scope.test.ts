import { describe, expect, it } from 'vitest';
import { IndexedDBLocalDatabase } from '../infrastructure/localDb/localDb';

describe('localDb transaction rollback snapshot scope', () => {
  it('does not clone unrelated operational tables for an Outbox/history-only transaction', async () => {
    const database = new IndexedDBLocalDatabase();
    const fallback = (database as any).memoryFallback as Map<string, Map<string, unknown>>;
    fallback.set('orders', new Map([['order-1', { id: 'order-1', unsupported: () => 'not cloneable' }]]));

    await expect(database.runTransaction(['outbox', 'syncHistory'], 'readwrite', tx => {
      database.saveOutboxWithTx(tx, {
        commandId: 'command-1',
        commandType: 'UPDATE_ORDER',
        aggregateType: 'orders',
        aggregateId: 'order-1',
        payload: { id: 'order-1' },
        createdAt: '2026-12-31T10:00:00.000Z',
        deviceId: 'device-1',
        actorAdminId: 'admin-1',
        status: 'pending',
        retryCount: 0,
      });
    })).resolves.toBeUndefined();

    expect(await database.getOutbox('command-1')).toMatchObject({
      commandId: 'command-1',
      status: 'pending',
    });
    expect(fallback.get('orders')?.has('order-1')).toBe(true);
  });

  it('still rolls back every touched sync store when a transaction aborts', async () => {
    const database = new IndexedDBLocalDatabase();
    const existing = {
      commandId: 'command-1',
      commandType: 'UPDATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'order-1',
      payload: { id: 'order-1', status: 'READY' },
      createdAt: '2026-12-31T10:00:00.000Z',
      deviceId: 'device-1',
      actorAdminId: 'admin-1',
      status: 'pending' as const,
      retryCount: 0,
    };
    await database.runTransaction(['outbox', 'syncHistory'], 'readwrite', tx => {
      database.saveOutboxWithTx(tx, existing);
    });

    await expect(database.runTransaction(['outbox', 'syncHistory'], 'readwrite', tx => {
      database.saveOutboxWithTx(tx, { ...existing, status: 'accepted' });
      throw new Error('SIMULATED_ABORT');
    })).rejects.toThrow('SIMULATED_ABORT');

    expect(await database.getOutbox('command-1')).toMatchObject({
      commandId: 'command-1',
      status: 'pending',
    });
  });
});
