import { describe, it, expect, vi } from 'vitest';
vi.mock('../localDb/localDb', () => ({
  localDb: { get: vi.fn(async () => null) },
}));
import { OutboxScheduler } from './outboxScheduler';
import type { OutboxRecord } from '../localDb/localDb';

const record = (payload: Record<string, unknown>): OutboxRecord => ({
  commandId: 'test-command', groupId: 'test-group', commandType: 'TEST',
  aggregateType: 'test', aggregateId: 'test-entity', payload,
  status: 'pending', createdAt: '2026-12-01T00:00:00Z',
} as OutboxRecord);

describe('payload dependencies', () => {
  it.each([
    { dependencies: ['missing'] },
    { dependencyCommandIds: ['missing'] },
    { dependsOn: ['missing'] },
    { dependsOn: 'missing' },
  ])('blocks unresolved explicit dependencies: %j', async payload => {
    const item = record(payload);
    const result = await new OutboxScheduler().schedule([item], [item]);
    expect(result.ready).toHaveLength(0);
    expect(result.blocked.get(item.commandId)?.unsatisfiedDependencies).toContain('missing');
  });
  it('allows a dependency already accepted', async () => {
    const item = record({ dependencies: ['previous'] });
    const previous = { ...record({}), commandId: 'previous', status: 'accepted' } as OutboxRecord;
    const result = await new OutboxScheduler().schedule([item], [item, previous]);
    expect(result.ready.map(r => r.commandId)).toContain(item.commandId);
  });
});


describe('business-day dependency aliases', () => {
  it.each(['dayId', 'day_id', 'businessDayId', 'business_day_id'])(
    'blocks a command whose %s references a missing local day',
    async field => {
      const item = {
        ...record({ [field]: 'missing-day' }),
        commandType: 'CREATE_PAYMENT',
        aggregateType: 'payments',
      } as OutboxRecord;
      const result = await new OutboxScheduler().schedule([item], [item]);
      expect(result.ready).toHaveLength(0);
      expect(result.blocked.get(item.commandId)?.unsatisfiedDependencies).toContain('missing-day');
    }
  );

  it('allows a command with a business-day reference when that day already exists locally', async () => {
    const { localDb } = await import('../localDb/localDb');
    vi.mocked(localDb.get).mockImplementation(async (table: string) =>
      table === 'businessDays' ? { id: 'day-1' } as never : null
    );
    const item = {
      ...record({ businessDayId: 'day-1' }),
      commandType: 'CREATE_PAYMENT',
      aggregateType: 'payments',
    } as OutboxRecord;
    const result = await new OutboxScheduler().schedule([item], [item]);
    expect(result.ready.map(command => command.commandId)).toContain(item.commandId);
  });
});


describe('legacy business-day creator dependencies', () => {
  it('keeps CREATE_ORDER behind a pending legacy CREATE_BUSINESS_DAY command', async () => {
    const creator = {
      ...record({ id: 'day-legacy' }),
      commandId: 'legacy-day-create',
      commandType: 'CREATE_BUSINESS_DAY',
      aggregateType: 'business_days',
      aggregateId: 'day-legacy',
      status: 'pending',
      createdAt: '2026-12-01T09:00:00.000Z',
    } as OutboxRecord;
    const order = {
      ...record({ dayId: 'day-legacy', customerId: 'customer-1' }),
      commandId: 'order-waits-for-legacy-day',
      commandType: 'CREATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'order-1',
      status: 'pending',
      createdAt: '2026-12-01T10:00:00.000Z',
    } as OutboxRecord;

    const result = await new OutboxScheduler().schedule([order], [creator, order]);
    expect(result.ready).toHaveLength(0);
    expect(result.blocked.get(order.commandId)?.unsatisfiedDependencies).toContain(creator.commandId);
  });
});

describe('per-aggregate causal ordering', () => {
  it('keeps a later mutation blocked behind an earlier failed mutation of the same order', async () => {
    const earlier = {
      ...record({ orderId: 'order-1', itemId: 'item-1' }),
      commandId: 'earlier-delivery',
      commandType: 'DELIVER_ORDER_ITEM',
      aggregateType: 'order_items',
      aggregateId: 'item-1',
      status: 'rejected',
      createdAt: '2026-12-01T09:00:00.000Z',
    } as OutboxRecord;
    const later = {
      ...record({ orderId: 'order-1', itemId: 'item-2' }),
      commandId: 'later-delivery',
      commandType: 'DELIVER_ORDER_ITEM',
      aggregateType: 'order_items',
      aggregateId: 'item-2',
      status: 'pending',
      createdAt: '2026-12-01T10:00:00.000Z',
    } as OutboxRecord;

    const result = await new OutboxScheduler().schedule([later], [earlier, later]);
    expect(result.ready).toHaveLength(0);
    expect(result.blocked.get(later.commandId)?.unsatisfiedDependencies).toContain(earlier.commandId);
  });

  it('does not block an independent order mutation behind another order failure', async () => {
    const earlier = {
      ...record({ orderId: 'order-1', itemId: 'item-1' }),
      commandId: 'failed-order-1',
      commandType: 'DELIVER_ORDER_ITEM',
      aggregateType: 'order_items',
      aggregateId: 'item-1',
      status: 'rejected',
      createdAt: '2026-12-01T09:00:00.000Z',
    } as OutboxRecord;
    const independent = {
      ...record({ id: 'order-2' }),
      commandId: 'independent-order-2',
      commandType: 'UPDATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'order-2',
      status: 'pending',
      createdAt: '2026-12-01T10:00:00.000Z',
    } as OutboxRecord;

    const result = await new OutboxScheduler().schedule([independent], [earlier, independent]);
    expect(result.ready.map(item => item.commandId)).toContain(independent.commandId);
  });
});

describe('scheduler progress diagnostics', () => {
  it('reports dependency lookup progress to an optional observer', async () => {
    const item = record({ dependencies: ['missing-prerequisite'] });
    const events: Array<{ stage: string; commandId?: string; dependencyId?: string }> = [];
    await new OutboxScheduler().schedule(
      [item],
      [item],
      async () => null,
      event => events.push(event)
    );
    const stages = events.map(event => event.stage);
    expect(stages).toContain('candidate.start');
    expect(stages).toContain('dependency.history_lookup.start');
    expect(stages).toContain('dependency.history_lookup.complete');
    expect(stages).toContain('candidate.complete');
    expect(stages).toContain('scheduler.complete');
  });
});
