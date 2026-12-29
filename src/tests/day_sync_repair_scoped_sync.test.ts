import { beforeEach, describe, expect, it, vi } from 'vitest';
import { localDb } from '../infrastructure/localDb/localDb';
import {
  ServerSyncTransport,
  SyncCommandRequest,
  SyncCommandResponse,
  SyncEngine,
  SyncPullResponse,
} from '../infrastructure/sync/syncEngine';
import { initializeCanonicalSyncState, setTestAppAuthSession } from './utils/testSetup';
import * as supabaseClient from '../services/supabase/client';
import { createDayRepairSnapshot, findPendingUnsupportedDayOrderCommands, hasAcceptedDayCreatorEvidence, isDayRepairOrderCommand, isExplicitlyOpenBusinessDay, isMissingDayCommand, isOrderCreationCommand, isSafeDayRepairItemUpdate, matchesExpectedOrderItems, matchesExpectedDayRepairOrder, orderIdForCommand, resolveRepairDayId, resolveRepairOrderId, shouldVerifyOnlyRepairOrder, verifyDayRepairOrders } from '../infrastructure/sync/dayRepairService';

describe('Day repair scoped synchronization', () => {
  it('reads authoritative order and item collections once for a whole day batch', async () => {
    const serverOrders = [
      { id: 'order-1', day_id: 'day-1', status: 'charging' },
      { id: 'order-2', day_id: 'day-1', status: 'charging' },
    ];
    const serverItems = [
      { id: 'item-1', order_id: 'order-1', device_type_id: 'device-1', total_price_minor: 100, has_charger: true },
      { id: 'item-2', order_id: 'order-2', device_type_id: 'device-1', total_price_minor: 150, has_charger: false },
    ];
    const rpcSpy = vi.spyOn(supabaseClient, 'invokeSupabaseRpc').mockImplementation(async (name: any, args: any) => {
      if (name === 'begin_sync_bootstrap') {
        return { data: { schema_version: 2, admin_id: 'admin_test_session' }, error: null } as any;
      }
      if (name === 'read_sync_bootstrap_page') {
        const entityType = String(args?.p_entity_type || '');
        return {
          data: {
            entity_type: entityType,
            rows: entityType === 'orders' ? serverOrders : entityType === 'order_items' ? serverItems : [],
            has_more: false,
          },
          error: null,
        } as any;
      }
      return { data: null, error: new Error('Unexpected RPC: ' + String(name)) } as any;
    });

    try {
      await verifyDayRepairOrders([
        {
          orderId: 'order-1', expectedDayId: 'day-1',
          expectedItems: [{ id: 'item-1', deviceTypeId: 'device-1', totalPriceMinor: 100, hasCharger: true }],
        },
        {
          orderId: 'order-2', expectedDayId: 'day-1',
          expectedItems: [{ id: 'item-2', deviceTypeId: 'device-1', totalPriceMinor: 150, hasCharger: false }],
        },
      ], 'admin_test_session');

      const names = rpcSpy.mock.calls.map(([name]) => String(name));
      expect(names.filter(name => name === 'begin_sync_bootstrap')).toHaveLength(2);
      expect(names.filter(name => name === 'read_sync_bootstrap_page')).toHaveLength(2);
    } finally {
      rpcSpy.mockRestore();
    }
  });

  it('creates a stable repair snapshot and detects changed order item data', () => {
    const original = [{
      id: 'order-1', customerId: 'customer-1', orderNumber: 4, note: 'offline note',
      items: [{ id: 'item-1', deviceTypeId: 'screen', priceMinor: 12000, hasCharger: true }],
    }];
    const reversed = [{
      ...original[0],
      items: [...original[0].items].reverse(),
    }];
    expect(createDayRepairSnapshot(original)).toEqual(createDayRepairSnapshot(reversed));
    expect(createDayRepairSnapshot(original)).not.toEqual(createDayRepairSnapshot([{
      ...original[0],
      items: [{ ...original[0].items[0], priceMinor: 13000 }],
    }]));
  });

  it('verifies order item IDs and key fields, not only the item count', () => {
    const expected = [
      { id: 'item-a', deviceTypeId: 'device-screen', totalPriceMinor: 12000, hasCharger: true },
      { id: 'item-b', deviceTypeId: 'device-battery', totalPriceMinor: 8000, hasCharger: false },
    ];
    const matchingRows = [
      { id: 'item-a', order_id: 'order-1', device_type_id: 'device-screen', total_price_minor: 12000, has_charger: true, status: 'pending' },
      { id: 'item-b', order_id: 'order-1', device_type_id: 'device-battery', total_price_minor: 8000, has_charger: false, status: 'pending' },
    ];
    expect(matchesExpectedOrderItems(matchingRows, 'order-1', expected)).toBe(true);
    expect(matchesExpectedOrderItems([
      { ...matchingRows[0] },
      { ...matchingRows[1], id: 'different-item' },
    ], 'order-1', expected)).toBe(false);
    expect(matchesExpectedOrderItems([
      { ...matchingRows[0] },
      { ...matchingRows[1], total_price_minor: 9999 },
    ], 'order-1', expected)).toBe(false);
    expect(matchesExpectedOrderItems([
      { ...matchingRows[0] },
      { ...matchingRows[1], has_charger: true },
    ], 'order-1', expected)).toBe(false);
    expect(matchesExpectedOrderItems([
      { ...matchingRows[0] },
      { ...matchingRows[1], device_type_id: 'device-screen' },
    ], 'order-1', expected)).toBe(false);
    expect(matchesExpectedOrderItems([], 'order-1', [])).toBe(false);
    expect(matchesExpectedOrderItems([], 'order-1', [], true)).toBe(true);
    expect(matchesExpectedOrderItems([matchingRows[0]], 'order-1', [], true)).toBe(false);
    expect(matchesExpectedOrderItems([
      { ...matchingRows[0], total_price_minor: 12000.5 },
      { ...matchingRows[1] },
    ], 'order-1', expected)).toBe(false);
    expect(matchesExpectedOrderItems([
      { ...matchingRows[0] },
      { ...matchingRows[1] },
      { ...matchingRows[1] },
    ], 'order-1', expected)).toBe(false);
  });

  it('verifies order customer, display number, balance snapshot, and notes against the server record', () => {
    const expected = {
      orderId: 'order-1',
      expectedDayId: 'day-1',
      expectedCustomerId: 'customer-1',
      expectedDisplayNumber: 17,
      expectedCustomerBalanceSnapshotMinor: -2500,
      expectedNotes: 'offline order note',
      expectedItems: [],
    };
    const serverOrder = {
      id: 'order-1',
      day_id: 'day-1',
      customer_id: 'customer-1',
      display_number: 17,
      customer_balance_snapshot_minor: -2500,
      notes: 'offline order note',
    };
    expect(matchesExpectedDayRepairOrder(serverOrder, expected)).toBe(true);
    expect(matchesExpectedDayRepairOrder({ ...serverOrder, customer_id: 'other-customer' }, expected)).toBe(false);
    expect(matchesExpectedDayRepairOrder({ ...serverOrder, display_number: 18 }, expected)).toBe(false);
    expect(matchesExpectedDayRepairOrder({ ...serverOrder, customer_balance_snapshot_minor: 0 }, expected)).toBe(false);
    expect(matchesExpectedDayRepairOrder({ ...serverOrder, notes: 'changed note' }, expected)).toBe(false);
    expect(matchesExpectedDayRepairOrder({ ...serverOrder, notes: null }, { ...expected, expectedNotes: '' })).toBe(true);
    expect(matchesExpectedDayRepairOrder({ ...serverOrder, customer_id: undefined }, expected)).toBe(false);
  });

  it('discovers missing-day dependencies on ADD_ORDER_ITEM using its local parent order', () => {
    const parent = {
      commandId: 'open-day-command',
      commandType: 'OPEN_DAY',
      aggregateType: 'business_days',
      aggregateId: 'local-day-1',
      payload: { id: 'local-day-1' },
      actorAdminId: 'admin-1',
      status: 'blocked',
    } as any;
    const addItem = {
      commandId: 'add-item-command',
      commandType: 'ADD_ORDER_ITEM',
      aggregateType: 'order_items',
      aggregateId: 'item-1',
      payload: { orderId: 'order-1' },
      actorAdminId: 'admin-1',
      status: 'blocked',
      dependencyCommandId: 'open-day-command',
    } as any;
    const localOrders = [{ id: 'order-1', dayId: 'local-day-1' }];
    expect(isMissingDayCommand(addItem, null, new Map([[parent.commandId, parent]]), localOrders)).toBe(true);
    expect(isMissingDayCommand(addItem, null, new Map([[parent.commandId, parent]]), [])).toBe(false);
    const itemOnlyCommand = { ...addItem, payload: {} };
    expect(isMissingDayCommand(
      itemOnlyCommand,
      null,
      new Map([[parent.commandId, parent]]),
      localOrders,
      [{ id: 'item-1', orderId: 'order-1' }]
    )).toBe(true);
  });

  it('keeps an unresolved-day command visible instead of dropping it from repair diagnostics', () => {
    const addItem = {
      commandId: 'add-item-without-parent',
      commandType: 'ADD_ORDER_ITEM',
      aggregateType: 'order_items',
      aggregateId: 'item-1',
      payload: {},
      actorAdminId: 'admin-1',
      status: 'rejected',
    } as any;
    expect(resolveRepairDayId(addItem, [])).toBe('unresolved:add-item-without-parent');
    expect(resolveRepairDayId(addItem, [{ id: 'order-1', dayId: 'day-2026-12-23' }])).toBe('unresolved:add-item-without-parent');
    const localOrderItems = [{ id: 'item-1', orderId: 'order-1' }];
    expect(resolveRepairOrderId(addItem, localOrderItems)).toBe('order-1');
    expect(resolveRepairDayId(addItem, [
      { id: 'order-1', dayId: 'day-2026-12-23' },
    ], localOrderItems)).toBe('day-2026-12-23');
  });

  it('resolves CREATE_ORDER day dependencies from the local order when payload dayId is absent', () => {
    const parent = {
      commandId: 'open-day-command',
      commandType: 'OPEN_DAY',
      aggregateType: 'business_days',
      aggregateId: 'local-day-1',
      payload: { id: 'local-day-1' },
    } as any;
    const createOrder = {
      commandId: 'create-order-command',
      commandType: 'CREATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'order-1',
      payload: {},
      status: 'blocked',
      dependencyCommandId: 'open-day-command',
    } as any;
    expect(isMissingDayCommand(
      createOrder,
      null,
      new Map([[parent.commandId, parent]]),
      [{ id: 'order-1', dayId: 'local-day-1' }]
    )).toBe(true);
  });

  it('classifies explicit missing business day failures without requiring a dependency record', () => {
    const failedCreate = {
      commandId: 'create-order-command',
      commandType: 'CREATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'order-1',
      payload: { dayId: 'local-day-1' },
      actorAdminId: 'admin-1',
      status: 'rejected',
      lastError: 'MISSING_BUSINESS_DAY',
    } as any;
    expect(isMissingDayCommand(failedCreate, null, new Map(), [])).toBe(true);
  });

  it('resolves ADD_ORDER_ITEM ownership from its local item record when payload omits orderId', () => {
    const addItem = {
      commandType: 'ADD_ORDER_ITEM',
      aggregateType: 'order_items',
      aggregateId: 'item-1',
      payload: {},
    } as any;
    expect(orderIdForCommand(addItem, [{ id: 'item-1', orderId: 'order-1' }])).toBe('order-1');
    expect(orderIdForCommand(addItem, [])).toBe('');
  });

  it('blocks completion when selected orders still have pending non-creation mutations', async () => {
    await localDb.set('orderItems', 'item-1', { id: 'item-1', orderId: 'order-1' } as any);
    const make = (commandId: string, commandType: string, aggregateType: string, aggregateId: string, payload: any, actorAdminId = 'admin_test_session') => ({
      commandId, commandType, aggregateType, aggregateId, payload,
      status: 'pending', createdAt: '2026-12-29T08:00:00.000Z', actorAdminId,
    } as any);
    await localDb.saveOutbox(make('create-order', 'CREATE_ORDER', 'orders', 'order-1', { id: 'order-1' }));
    await localDb.saveOutbox(make('deliver-item', 'DELIVER_ORDER_ITEM', 'order_items', 'item-1', { orderId: 'order-1', itemId: 'item-1' }));
    await localDb.saveOutbox(make('cancel-order', 'CANCEL_ORDER', 'orders', 'order-1', { orderId: 'order-1' }));
    const safeOrderId = '22222222-2222-4222-8222-222222222222';
    const safeItemId = '11111111-1111-4111-8111-111111111111';
    await localDb.saveOutbox(make('safe-charger-update', 'UPDATE_ORDER_ITEM', 'order_items', safeItemId, {
      id: safeItemId, itemId: safeItemId, orderItemId: safeItemId, orderId: safeOrderId,
      deviceTypeId: '33333333-3333-4333-8333-333333333333',
      hasCharger: false, expectedVersion: 1, resetGeneration: 49,
    }));
    await localDb.saveOutbox(make('foreign-safe-update', 'UPDATE_ORDER_ITEM', 'order_items', 'item-1', {
      id: 'item-1', itemId: 'item-1', orderItemId: 'item-1', orderId: 'order-1',
      deviceTypeId: 'device-1', hasCharger: false, expectedVersion: 1, resetGeneration: 49,
    }, 'another-admin'));
    await localDb.saveOutbox(make('unrelated', 'UPDATE_ORDER', 'orders', 'order-2', { orderId: 'order-2' }));
    await localDb.saveOutbox(make('payment', 'CREATE_PAYMENT', 'payments', 'payment-1', { orderId: 'order-1' }));

    const pending = await findPendingUnsupportedDayOrderCommands(['order-1', safeOrderId], 'admin_test_session');
    expect(pending.map(item => item.commandId).sort()).toEqual(['cancel-order', 'deliver-item', 'foreign-safe-update']);
  });

  it('allows only a versioned charger-selection item update in day repair', () => {
    const safeUpdate = {
      commandId: 'safe-update',
      commandType: 'UPDATE_ORDER_ITEM',
      aggregateType: 'order_items',
      aggregateId: 'order-1',
      payload: {
        id: '11111111-1111-4111-8111-111111111111',
        itemId: '11111111-1111-4111-8111-111111111111',
        orderItemId: '11111111-1111-4111-8111-111111111111',
        orderId: '22222222-2222-4222-8222-222222222222',
        deviceTypeId: '33333333-3333-4333-8333-333333333333',
        hasCharger: false,
        expectedVersion: 1,
        resetGeneration: 49,
      },
    } as any;
    expect(isSafeDayRepairItemUpdate(safeUpdate)).toBe(true);
    expect(isDayRepairOrderCommand(safeUpdate)).toBe(true);
    expect(isSafeDayRepairItemUpdate({
      ...safeUpdate,
      payload: { ...safeUpdate.payload, manualPriceMinor: 150 },
    })).toBe(false);
    expect(isSafeDayRepairItemUpdate({
      ...safeUpdate,
      payload: { ...safeUpdate.payload, status: 'delivered' },
    })).toBe(false);
  });

  it('keeps payment, ledger, delivery, and unrelated commands outside day repair scope', () => {
    const command = (commandType: string) => ({ commandType } as any);
    expect(isOrderCreationCommand(command('CREATE_ORDER'))).toBe(true);
    expect(isOrderCreationCommand(command('ADD_ORDER_ITEM'))).toBe(true);
    expect(isOrderCreationCommand(command('CREATE_PAYMENT'))).toBe(false);
    expect(isOrderCreationCommand(command('PAYMENT_ALLOCATION'))).toBe(false);
    expect(isOrderCreationCommand(command('DELIVER_ORDER_ITEM'))).toBe(false);
    expect(isOrderCreationCommand(command('LEDGER_ENTRY'))).toBe(false);
  });

  it('requires consistent OPEN_DAY acceptance evidence before order synchronization', () => {
    expect(hasAcceptedDayCreatorEvidence('accepted', 'SUCCESS')).toBe(true);
    expect(hasAcceptedDayCreatorEvidence('accepted', 'SUCCEEDED')).toBe(true);
    expect(hasAcceptedDayCreatorEvidence('accepted', null)).toBe(true);
    expect(hasAcceptedDayCreatorEvidence(undefined, 'SUCCESS')).toBe(true);
    expect(hasAcceptedDayCreatorEvidence('pending', 'SUCCESS')).toBe(false);
    expect(hasAcceptedDayCreatorEvidence('accepted', 'FAILED')).toBe(false);
    expect(hasAcceptedDayCreatorEvidence(undefined, 'PENDING')).toBe(false);
    expect(hasAcceptedDayCreatorEvidence(undefined, undefined)).toBe(false);
  });

  it('resumes completed orders in verify-only mode and syncs unfinished orders', () => {
    const completed = ['order-1', 'order-3'];
    expect(shouldVerifyOnlyRepairOrder(completed, 'order-1')).toBe(true);
    expect(shouldVerifyOnlyRepairOrder(completed, 'order-2')).toBe(false);
    expect(shouldVerifyOnlyRepairOrder(undefined, 'order-1')).toBe(false);
  });

  it('requires explicit evidence that the server business day is open', () => {
    expect(isExplicitlyOpenBusinessDay({ is_closed: false })).toBe(true);
    expect(isExplicitlyOpenBusinessDay({ status: 'OPEN' })).toBe(true);
    expect(isExplicitlyOpenBusinessDay({ is_closed: true, status: 'CLOSED' })).toBe(false);
    expect(isExplicitlyOpenBusinessDay({ is_closed: true, status: 'OPEN' })).toBe(false);
    expect(isExplicitlyOpenBusinessDay({ is_closed: false, status: 'CLOSED' })).toBe(false);
    expect(isExplicitlyOpenBusinessDay({})).toBe(false);
    expect(isExplicitlyOpenBusinessDay({ status: 'UNKNOWN' })).toBe(false);
  });

  beforeEach(async () => {
    await localDb.clear();
    setTestAppAuthSession();
    await initializeCanonicalSyncState();
  });

  it('pushes only the explicitly selected day command and leaves unrelated outbox work untouched', async () => {
    const pushed: string[] = [];
    const transport: ServerSyncTransport = {
      pushCommand: async (request: SyncCommandRequest): Promise<SyncCommandResponse> => {
        pushed.push(request.commandId);
        return { success: true, serverVersion: 1, rpcReached: true };
      },
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    };
    const engine = new SyncEngine(transport);

    await engine.queueCommand('11111111-1111-4111-8111-111111111111', 'OPEN_DAY', 'business_days', '22222222-2222-4222-8222-222222222222', {
      id: '22222222-2222-4222-8222-222222222222', businessDate: '2026-12-23',
    }, 'device-1', 'admin_test_session');
    await engine.queueCommand('33333333-3333-4333-8333-333333333333', 'UPDATE_CUSTOMER', 'customers', '44444444-4444-4444-8444-444444444444', {
      id: '44444444-4444-4444-8444-444444444444', name: 'Unrelated',
    }, 'device-1', 'admin_test_session');

    const result = await engine.synchronize(new Set(['11111111-1111-4111-8111-111111111111']));

    expect(result.pushed).toBe(1);
    expect(pushed).toEqual(['11111111-1111-4111-8111-111111111111']);
    expect((await localDb.getOutbox('11111111-1111-4111-8111-111111111111'))?.status).toBe('accepted');
    expect((await localDb.getOutbox('33333333-3333-4333-8333-333333333333'))?.status).toBe('pending');
  });

  it('resumes only selected commands when a day-specific sync is requested', async () => {
    const transport: ServerSyncTransport = {
      pushCommand: async (): Promise<SyncCommandResponse> => ({
        success: true, serverVersion: 1, rpcReached: true,
      }),
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [], latestSequence: cursor, serverResetGeneration: 1,
      }),
    };
    const engine = new SyncEngine(transport);
    await engine.queueCommand('55555555-5555-4555-8555-555555555555', 'CREATE_ORDER', 'orders', '66666666-6666-4666-8666-666666666666', {}, 'device-1', 'admin_test_session');
    await engine.queueCommand('77777777-7777-4777-8777-777777777777', 'CREATE_ORDER', 'orders', '88888888-8888-4888-8888-888888888888', {}, 'device-1', 'admin_test_session');

    const selected = await localDb.getOutbox('55555555-5555-4555-8555-555555555555');
    const unrelated = await localDb.getOutbox('77777777-7777-4777-8777-777777777777');
    expect(selected).toBeDefined();
    expect(unrelated).toBeDefined();
    await localDb.saveOutbox({ ...selected!, status: 'syncing', lastError: 'Interrupted attempt' });
    await localDb.saveOutbox({ ...unrelated!, status: 'syncing', lastError: 'Interrupted attempt' });

    await engine.resumePendingOutbox('admin_test_session', new Set(['55555555-5555-4555-8555-555555555555']));

    expect((await localDb.getOutbox('55555555-5555-4555-8555-555555555555'))?.status).toBe('pending');
    expect((await localDb.getOutbox('77777777-7777-4777-8777-777777777777'))?.status).toBe('syncing');
  });
});
