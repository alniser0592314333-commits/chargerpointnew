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
