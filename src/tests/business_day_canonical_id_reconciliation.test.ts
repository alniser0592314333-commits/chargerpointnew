import { beforeEach, describe, expect, it } from 'vitest';
import { localDb } from '../infrastructure/localDb/localDb';
import { SyncCommandRequest, SyncCommandResponse, SyncEngine, SyncPullResponse } from '../infrastructure/sync/syncEngine';
import { ensureStoreHydrated, reconcileAcceptedBusinessDay, reconcileBusinessDayRecoveryAfterServerCheck, resetStoreMemory } from '../components/pages/dayOrdersStore';
import { initializeCanonicalSyncState, setTestAppAuthSession } from './utils/testSetup';

describe('canonical business-day ID reconciliation', () => {
  beforeEach(async () => {
    await localDb.clear();
    await initializeCanonicalSyncState();
    await localDb.setSyncState({
      table: 'global',
      lastAppliedChangeSequence: 0,
      lastPulledAt: '2026-12-26T06:00:00.000Z',
      resetGeneration: 1,
      status: 'READY',
    });
    setTestAppAuthSession();
    const authFixture = JSON.parse(localStorage.getItem('app_auth_session') || '{}');
    authFixture.userId = 'admin-1';
    localStorage.setItem('app_auth_session', JSON.stringify(authFixture));
    await localDb.set('businessDays', 'local-day-id', {
      id: 'local-day-id',
      businessDate: '2026-12-26',
      isClosed: false,
      createdAt: '2026-12-26T06:00:00.000Z',
      updatedAt: '2026-12-26T06:00:00.000Z',
      version: 1,
    });
    await localDb.set('orders', 'local-order-id', {
      id: 'local-order-id',
      dayId: 'local-day-id',
      customerId: 'customer-1',
      displayNumber: 1,
      internalSequence: 1,
      status: 'pending',
      createdAt: '2026-12-26T06:05:00.000Z',
      updatedAt: '2026-12-26T06:05:00.000Z',
      version: 1,
    });
    resetStoreMemory();
    await ensureStoreHydrated();
    await localDb.saveOverlay({
      commandId: 'create-order-command',
      mutationKey: 'order:local-order-id',
      entityType: 'orders',
      entityId: 'local-order-id',
      operation: 'CREATE',
      entityPayload: {
        id: 'local-order-id',
        dayId: 'local-day-id',
        customerId: 'customer-1',
        createdAt: '2026-12-26T06:05:00.000Z',
      },
      sequence: await localDb.getNextSequence(),
      createdAt: '2026-12-26T06:05:00.000Z',
      status: 'PENDING',
    });
  });

  it('blocks a missing-day server error even when it is classified as a database constraint', async () => {
    const engine = new SyncEngine({
      pushCommand: async (): Promise<SyncCommandResponse> => ({
        success: false,
        error: 'MISSING_BUSINESS_DAY: referenced business day does not exist',
        errorClass: 'DATABASE_CONSTRAINT',
        failureStage: 'REMOTE_EXECUTION',
        rpcReached: true,
      }),
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    });
    await localDb.saveMutationSnapshot({
      commandId: 'create-order-command',
      createdAt: '2026-12-26T06:05:00.000Z',
      records: [{
        table: 'orders',
        id: 'local-order-id',
        existed: false,
        data: null,
      }],
    });
    await engine.queueCommand(
      'create-order-command',
      'CREATE_ORDER',
      'orders',
      'local-order-id',
      { id: 'local-order-id', dayId: 'local-day-id', customerId: 'customer-1' },
      'device-1',
      'admin-1'
    );

    await engine.synchronize();

    const outbox = (await localDb.listOutbox()).find(item => item.commandId === 'create-order-command');
    const history = await localDb.getHistoryByCommandId('create-order-command');
    expect(outbox?.status).toBe('blocked');
    expect(outbox?.lastError).toMatch(/^MISSING_BUSINESS_DAY:/);
    expect(history).toMatchObject({
      state: 'BLOCKED',
      errorClass: 'MISSING_BUSINESS_DAY',
      failureStage: 'REMOTE_EXECUTION',
      retryEligible: false,
    });
    expect(await localDb.getOverlay('create-order-command')).toBeTruthy();
    expect(await localDb.getMutationSnapshot('create-order-command')).toBeTruthy();
  });

  it('repoints and releases a rejected order when its recorded failure proves the old day foreign key is missing', async () => {
    const engine = new SyncEngine({
      pushCommand: async (): Promise<SyncCommandResponse> => ({ success: true, rpcReached: true }),
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    });
    await engine.queueCommand(
      'create-order-command',
      'CREATE_ORDER',
      'orders',
      'local-order-id',
      { id: 'local-order-id', dayId: 'local-day-id', customerId: 'customer-1' },
      'device-1',
      'admin-1'
    );
    const order = (await localDb.listOutbox()).find(item => item.commandId === 'create-order-command')!;
    order.status = 'rejected';
    order.lastError = 'DATABASE_CONSTRAINT: violates foreign key constraint "orders_day_id_fkey"';
    await localDb.saveOutbox(order);
    const history = await localDb.getHistoryByCommandId(order.commandId);
    if (history) {
      history.state = 'FAILED';
      history.errorClass = 'DATABASE_CONSTRAINT';
      history.errorMessage = order.lastError;
      await localDb.saveHistory(history);
    }

    await reconcileAcceptedBusinessDay({
      commandId: 'recovered-day-command',
      actorAdminId: 'admin-1',
      commandType: 'OPEN_DAY',
      aggregateType: 'business_days',
      aggregateId: 'local-day-id',
      payload: { id: 'local-day-id', businessDate: '2026-12-26' },
      status: 'accepted',
      createdAt: '2026-12-26T06:00:00.000Z',
    } as any, {
      success: true,
      result: { businessDayId: 'server-day-id' },
      rpcReached: true,
    });

    const repaired = await localDb.getOutbox('create-order-command');
    expect(repaired).toMatchObject({
      status: 'pending',
      payload: { dayId: 'server-day-id' },
      lastError: undefined,
    });
    expect((await localDb.getHistoryByCommandId('create-order-command'))?.state).toBe('PENDING');
    expect(await localDb.get('orders', 'local-order-id')).toMatchObject({ dayId: 'server-day-id' });
  });

  it('repoints a blocked order to the server day ID before the dependent command is sent', async () => {
    const localDay = await localDb.get('businessDays', 'local-day-id') as any;
    await localDb.set('businessDays', 'local-day-id', {
      ...localDay,
      status: 'CLOSED',
      isClosed: true,
      closedAt: '2026-12-26T06:20:00.000Z',
    });
    resetStoreMemory();
    await ensureStoreHydrated();
    // Snapshot rekeying is account-scoped through its owning Outbox command.
    // Seed that owner explicitly; orphan snapshots without an owner fail closed.
    await localDb.saveOutbox({
      commandId: 'update-order-command',
      commandType: 'UPDATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'local-order-id',
      payload: { id: 'local-order-id', dayId: 'local-day-id' },
      actorAdminId: 'admin-1',
      deviceId: 'device-1',
      status: 'conflict',
      retryCount: 0,
      createdAt: '2026-12-26T06:06:00.000Z',
    } as any);
    await localDb.saveMutationSnapshot({
      commandId: 'update-order-command',
      createdAt: '2026-12-26T06:06:00.000Z',
      records: [{
        table: 'orders',
        id: 'local-order-id',
        existed: true,
        data: { id: 'local-order-id', dayId: 'local-day-id', createdAt: '2026-12-26T06:05:00.000Z' },
      }],
      items: [{
        table: 'orders',
        id: 'local-order-id',
        existed: true,
        previousRecord: { id: 'local-order-id', dayId: 'local-day-id' },
      }],
    });
    const requests: SyncCommandRequest[] = [];
    const transport = {
      pushCommand: async (request: SyncCommandRequest): Promise<SyncCommandResponse> => {
        requests.push(request);
        if (request.commandType === 'OPEN_DAY') {
          return {
            success: true,
            result: { businessDayId: 'server-day-id' },
            rpcReached: true,
          };
        }
        if (request.commandType === 'CREATE_ORDER') {
          expect((request.payload as any).dayId).toBe('server-day-id');
          expect(await localDb.getOverlay('create-order-command')).toMatchObject({
            entityPayload: { dayId: 'server-day-id' },
          });
        }
        if (request.commandType === 'CLOSE_DAY') {
          expect((request.payload as any).id).toBe('server-day-id');
          expect((await localDb.getOutbox('close-day-command'))?.aggregateId).toBe('server-day-id');
          expect((await localDb.getHistoryByCommandId('close-day-command'))?.entityId).toBe('server-day-id');
          expect((await localDb.getHistoryByCommandId('close-day-command'))?.dependencyCommandId).toBe('open-day-command');
          expect(await localDb.getOverlay('close-day-command')).toMatchObject({
            entityId: 'server-day-id',
            mutationKey: 'businessDays:server-day-id',
          });
          const closeSnapshot = await localDb.getMutationSnapshot('close-day-command');
          expect(closeSnapshot?.records?.[0]).toMatchObject({
            table: 'businessDays',
            id: 'server-day-id',
            data: { id: 'server-day-id' },
          });
        }
        return { success: true, rpcReached: true };
      },
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    };
    const engine = new SyncEngine(transport);
    await engine.queueCommand(
      'update-order-command',
      'UPDATE_ORDER',
      'orders',
      'local-order-id',
      { id: 'local-order-id', dayId: 'local-day-id' },
      'device-1',
      'admin-1'
    );
    const acceptedUpdate = await localDb.getOutbox('update-order-command');
    acceptedUpdate!.status = 'conflict';
    await localDb.saveOutbox(acceptedUpdate!);
    engine.onCommandAccepted = reconcileAcceptedBusinessDay;

    await engine.queueCommand(
      'open-day-command',
      'OPEN_DAY',
      'business_days',
      'local-day-id',
      { id: 'local-day-id', businessDate: '2026-12-26', isClosed: false },
      'device-1',
      'admin-1'
    );
    await engine.queueCommand(
      'create-order-command',
      'CREATE_ORDER',
      'orders',
      'local-order-id',
      {
        id: 'local-order-id',
        dayId: 'local-day-id',
        customerId: 'customer-1',
        createdAt: '2026-12-26T06:05:00.000Z',
      },
      'device-1',
      'admin-1',
      undefined,
      { dependencyCommandId: 'open-day-command' }
    );
    await engine.queueCommand(
      'close-day-command',
      'CLOSE_DAY',
      'business_days',
      'local-day-id',
      { id: 'local-day-id' },
      'device-1',
      'admin-1',
      undefined,
      { dependencyCommandId: 'open-day-command' }
    );
    await localDb.saveOverlay({
      commandId: 'close-day-command',
      mutationKey: 'businessDays:local-day-id',
      entityType: 'businessDays',
      entityId: 'local-day-id',
      operation: 'PATCH',
      patch: { status: 'CLOSED', isClosed: true },
      entityPayload: { id: 'local-day-id', status: 'CLOSED', isClosed: true },
      sequence: await localDb.getNextSequence(),
      createdAt: '2026-12-26T06:20:00.000Z',
      status: 'PENDING',
    });
    await localDb.saveMutationSnapshot({
      commandId: 'close-day-command',
      createdAt: '2026-12-26T06:20:00.000Z',
      records: [{
        table: 'businessDays',
        id: 'local-day-id',
        existed: true,
        data: { id: 'local-day-id', status: 'OPEN', isClosed: false },
      }],
    });

    const orderOutbox = (await localDb.listOutbox()).find(item => item.commandId === 'create-order-command');
    expect(orderOutbox).toBeDefined();
    orderOutbox!.status = 'blocked';
    orderOutbox!.lastError = 'MISSING_BUSINESS_DAY: referenced day is absent';
    await localDb.saveOutbox(orderOutbox!);
    const orderHistory = await localDb.getHistoryByCommandId('create-order-command');
    if (orderHistory) {
      orderHistory.state = 'BLOCKED';
      orderHistory.errorClass = 'MISSING_BUSINESS_DAY';
      orderHistory.errorMessage = orderOutbox!.lastError;
      await localDb.saveHistory(orderHistory);
    }

    const result = await engine.synchronize();

    expect(result.pushed).toBe(3);
    expect(requests[0].commandType).toBe('OPEN_DAY');
    expect(requests.some(request => request.commandType === 'CREATE_ORDER' && (request.payload as any).dayId === 'server-day-id')).toBe(true);
    expect(requests.some(request => request.commandType === 'CLOSE_DAY' && (request.payload as any).id === 'server-day-id')).toBe(true);
    expect(await localDb.get('businessDays', 'local-day-id')).toBeNull();
    expect(await localDb.get('businessDays', 'server-day-id')).toMatchObject({
      id: 'server-day-id',
      businessDate: '2026-12-26',
      isClosed: true,
      status: 'CLOSED',
    });
    expect(await localDb.get('orders', 'local-order-id')).toMatchObject({
      id: 'local-order-id',
      dayId: 'server-day-id',
      createdAt: '2026-12-26T06:05:00.000Z',
    });
    const updatedSnapshot = await localDb.getMutationSnapshot('update-order-command');
    expect(updatedSnapshot?.records?.[0].data).toMatchObject({ dayId: 'server-day-id' });
    expect(updatedSnapshot?.items?.[0].previousRecord).toMatchObject({ dayId: 'server-day-id' });
    expect((await localDb.getHistoryByCommandId('create-order-command'))?.state).toBe('SUCCESS');
  });
  it('removes a stale OPEN_DAY dependency when an authoritative day already exists', async () => {
    const engine = new SyncEngine({
      pushCommand: async (): Promise<SyncCommandResponse> => ({ success: true, rpcReached: true }),
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    });
    await engine.queueCommand(
      'old-open-day-command',
      'OPEN_DAY',
      'business_days',
      'local-day-id',
      { id: 'local-day-id', businessDate: '2026-12-26' },
      'device-1',
      'admin-1'
    );
    await engine.queueCommand(
      'create-order-command',
      'CREATE_ORDER',
      'orders',
      'local-order-id',
      { id: 'local-order-id', dayId: 'local-day-id', customerId: 'customer-1' },
      'device-1',
      'admin-1',
      undefined,
      { dependencyCommandId: 'old-open-day-command' }
    );

    const oldOpenDay = (await localDb.listOutbox()).find(item => item.commandId === 'old-open-day-command')!;
    oldOpenDay.status = 'conflict';
    oldOpenDay.lastError = 'CONFLICT: previous open-day attempt requires review';
    await localDb.saveOutbox(oldOpenDay);
    const oldOpenHistory = await localDb.getHistoryByCommandId(oldOpenDay.commandId);
    oldOpenHistory!.state = 'CONFLICT';
    oldOpenHistory!.errorClass = 'CONFLICT';
    await localDb.saveHistory(oldOpenHistory!);

    const order = (await localDb.listOutbox()).find(item => item.commandId === 'create-order-command')!;
    order.status = 'blocked';
    order.lastError = 'MISSING_BUSINESS_DAY: local-day-id';
    await localDb.saveOutbox(order);
    const orderHistory = await localDb.getHistoryByCommandId(order.commandId);
    orderHistory!.state = 'BLOCKED';
    orderHistory!.errorClass = 'MISSING_BUSINESS_DAY';
    await localDb.saveHistory(orderHistory!);

    await reconcileAcceptedBusinessDay({
      commandId: '',
      actorAdminId: 'admin-1',
      commandType: 'OPEN_DAY',
      aggregateType: 'business_days',
      aggregateId: 'local-day-id',
      payload: { id: 'local-day-id', businessDate: '2026-12-26' },
      status: 'accepted',
      createdAt: '2026-12-26T06:00:00.000Z',
    } as any, {
      success: true,
      result: {
        businessDayId: 'server-day-id',
        businessDay: {
          id: 'server-day-id',
          businessDate: '2026-12-26',
          status: 'OPEN',
          isClosed: false,
          createdAt: '2026-12-26T06:00:00.000Z',
          updatedAt: '2026-12-26T06:00:00.000Z',
          version: 1,
        },
      },
      rpcReached: true,
    });

    const repairedOrder = (await localDb.listOutbox()).find(item => item.commandId === 'create-order-command')!;
    expect(repairedOrder.status).toBe('pending');
    expect(repairedOrder.payload).toMatchObject({ dayId: 'server-day-id' });
    expect(repairedOrder.dependencyCommandId).toBeUndefined();
    expect(repairedOrder.dependencyCommandIds).toBeUndefined();
    const repairedHistory = await localDb.getHistoryByCommandId('create-order-command');
    expect(repairedHistory).toMatchObject({
      state: 'PENDING',
      entityId: 'local-order-id',
    });
    expect(repairedHistory?.dependencyCommandId).toBeUndefined();
    expect(repairedHistory?.dependencyCommandIds).toBeUndefined();
    expect((await localDb.getHistoryByCommandId('old-open-day-command'))?.state).toBe('CONFLICT');
    expect(await localDb.get('businessDays', 'local-day-id')).toBeNull();
    expect(await localDb.get('businessDays', 'server-day-id')).toBeTruthy();
  });

  it('retries a legacy Load failed OPEN_DAY with the same command identity and releases dependent order and item commands', async () => {
    const requests: SyncCommandRequest[] = [];
    let openAttempts = 0;
    const transport = {
      pushCommand: async (request: SyncCommandRequest): Promise<SyncCommandResponse> => {
        requests.push(request);
        if (request.commandType === 'OPEN_DAY' && openAttempts++ === 0) {
          return { success: false, error: 'Load failed', rpcReached: true };
        }
        if (request.commandType === 'OPEN_DAY') {
          return {
            success: true,
            result: {
              businessDayId: 'server-day-id',
              businessDay: {
                id: 'server-day-id',
                businessDate: '2026-12-26',
                status: 'OPEN',
                isClosed: false,
                createdAt: '2026-12-26T06:00:00.000Z',
                updatedAt: '2026-12-26T06:00:00.000Z',
                version: 1,
              },
            },
            rpcReached: true,
          };
        }
        return { success: true, rpcReached: true };
      },
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    };
    const engine = new SyncEngine(transport);
    engine.onCommandAccepted = reconcileAcceptedBusinessDay;

    await engine.queueCommand(
      'open-day-command',
      'OPEN_DAY',
      'business_days',
      'local-day-id',
      { id: 'local-day-id', businessDate: '2026-12-26', isClosed: false },
      'device-1',
      'admin-1'
    );
    await engine.queueCommand(
      'create-order-command',
      'CREATE_ORDER',
      'orders',
      'local-order-id',
      {
        id: 'local-order-id',
        dayId: 'local-day-id',
        customerId: 'customer-1',
        createdAt: '2026-12-26T06:05:00.000Z',
      },
      'device-1',
      'admin-1',
      undefined,
      { dependencyCommandId: 'open-day-command' }
    );
    await localDb.set('deviceTypes', 'device-type-id', { id: 'device-type-id', name: 'Test device' });
    await engine.queueCommand(
      'add-item-command',
      'ADD_ORDER_ITEM',
      'order_items',
      'local-item-id',
      { id: 'local-item-id', orderId: 'local-order-id', deviceTypeId: 'device-type-id' },
      'device-1',
      'admin-1',
      undefined,
      { dependencyCommandId: 'create-order-command' }
    );
    await engine.queueCommand(
      'update-item-command',
      'UPDATE_ORDER_ITEM',
      'order_items',
      'local-item-id',
      { id: 'local-item-id', itemId: 'local-item-id', orderId: 'local-order-id', status: 'ready' },
      'device-1',
      'admin-1',
      undefined,
      { dependencyCommandId: 'add-item-command' }
    );

    await engine.synchronize();

    expect(await localDb.getOutbox('open-day-command')).toMatchObject({
      status: 'rejected',
      lastError: 'NETWORK: Load failed',
    });
    expect(await localDb.getOutbox('create-order-command')).toMatchObject({ status: 'blocked' });
    expect(await localDb.getOutbox('add-item-command')).toMatchObject({ status: 'blocked' });
    expect(await localDb.getOutbox('update-item-command')).toMatchObject({ status: 'blocked' });

    const recovered = await engine.synchronize();

    expect(recovered.pushed).toBe(4);
    const openRequests = requests.filter(request => request.commandType === 'OPEN_DAY');
    expect(openRequests).toHaveLength(2);
    expect(openRequests[0].commandId).toBe('open-day-command');
    expect(openRequests[1].commandId).toBe('open-day-command');
    expect(openRequests[1].payload).toEqual(openRequests[0].payload);
    const orderRequest = requests.find(request => request.commandType === 'CREATE_ORDER');
    expect((orderRequest?.payload as any)?.dayId).toBe('server-day-id');
    expect(requests.map(request => request.commandType)).toEqual([
      'OPEN_DAY', 'OPEN_DAY', 'CREATE_ORDER', 'ADD_ORDER_ITEM', 'UPDATE_ORDER_ITEM',
    ]);
    expect((await localDb.getHistoryByCommandId('open-day-command'))?.state).toBe('SUCCESS');
    expect((await localDb.getHistoryByCommandId('create-order-command'))?.state).toBe('SUCCESS');
    expect((await localDb.getHistoryByCommandId('add-item-command'))?.state).toBe('SUCCESS');
    expect((await localDb.getHistoryByCommandId('update-item-command'))?.state).toBe('SUCCESS');
  });

  it('keeps the original day ID when the authoritative server confirms that same ID', async () => {
    const transport = {
      pushCommand: async (): Promise<SyncCommandResponse> => ({ success: true, rpcReached: true }),
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    };
    const engine = new SyncEngine(transport);
    await engine.queueCommand(
      'recreated-open-day-command',
      'OPEN_DAY',
      'business_days',
      'local-day-id',
      { id: 'local-day-id', businessDate: '2026-12-26', isClosed: false },
      'device-1',
      'admin-1'
    );
    await engine.queueCommand(
      'create-order-command',
      'CREATE_ORDER',
      'orders',
      'local-order-id',
      { id: 'local-order-id', dayId: 'local-day-id', customerId: 'customer-1' },
      'device-1',
      'admin-1'
    );

    const order = (await localDb.listOutbox()).find(item => item.commandId === 'create-order-command')!;
    order.status = 'blocked';
    order.lastError = 'MISSING_BUSINESS_DAY: local-day-id';
    await localDb.saveOutbox(order);
    const history = await localDb.getHistoryByCommandId(order.commandId);
    history!.state = 'BLOCKED';
    history!.errorClass = 'MISSING_BUSINESS_DAY';
    await localDb.saveHistory(history!);

    const openDay = (await localDb.listOutbox()).find(item => item.commandId === 'recreated-open-day-command')!;
    await reconcileAcceptedBusinessDay(openDay, {
      success: true,
      result: { businessDayId: 'local-day-id' },
      rpcReached: true,
    });

    const repairedOrder = (await localDb.listOutbox()).find(item => item.commandId === 'create-order-command')!;
    expect(repairedOrder.status).toBe('pending');
    expect(repairedOrder.payload).toMatchObject({ dayId: 'local-day-id' });
    expect(repairedOrder.dependencyCommandId).toBe('recreated-open-day-command');
    expect((await localDb.getHistoryByCommandId(order.commandId))?.state).toBe('PENDING');
    expect(await localDb.get('businessDays', 'local-day-id')).toBeTruthy();
  });


  it('leaves payment commands, overlays, and mutation snapshots untouched during day recovery', async () => {
    const engine = new SyncEngine({
      pushCommand: async (): Promise<SyncCommandResponse> => ({ success: true, rpcReached: true }),
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    });
    await engine.queueCommand(
      'independent-payment-command',
      'CREATE_PAYMENT',
      'payments',
      'payment-1',
      {
        id: 'payment-1',
        orderId: 'local-order-id',
        dayId: 'local-day-id',
        amount: 125,
        currency: 'ILS',
      },
      'device-1',
      'admin-1'
    );
    const paymentCommand = await localDb.getOutbox('independent-payment-command');
    paymentCommand!.status = 'blocked';
    paymentCommand!.lastError = 'PAYMENT_REQUIRES_REVIEW';
    await localDb.saveOutbox(paymentCommand!);
    const paymentHistory = await localDb.getHistoryByCommandId('independent-payment-command');
    paymentHistory!.state = 'BLOCKED';
    paymentHistory!.errorMessage = 'PAYMENT_REQUIRES_REVIEW';
    await localDb.saveHistory(paymentHistory!);
    await localDb.saveOverlay({
      commandId: 'independent-payment-command',
      mutationKey: 'payment:payment-1',
      entityType: 'payments',
      entityId: 'payment-1',
      operation: 'CREATE',
      entityPayload: {
        id: 'payment-1',
        orderId: 'local-order-id',
        dayId: 'local-day-id',
        amount: 125,
        currency: 'ILS',
      },
      sequence: await localDb.getNextSequence(),
      createdAt: '2026-12-26T06:10:00.000Z',
      status: 'PENDING',
    });
    await localDb.saveMutationSnapshot({
      commandId: 'independent-payment-command',
      createdAt: '2026-12-26T06:10:00.000Z',
      records: [{
        table: 'payments',
        id: 'payment-1',
        existed: false,
        data: null,
      }],
    });

    await engine.queueCommand(
      'other-account-payment-command',
      'CREATE_PAYMENT',
      'payments',
      'other-payment-1',
      {
        id: 'other-payment-1',
        orderId: 'other-order-id',
        dayId: 'local-day-id',
        amount: 80,
        currency: 'ILS',
      },
      'device-2',
      'admin-2'
    );
    const beforeOtherAccountPayment = await localDb.getOutbox('other-account-payment-command');
    const beforeOutbox = await localDb.getOutbox('independent-payment-command');
    const beforeHistory = await localDb.getHistoryByCommandId('independent-payment-command');
    const beforeOverlay = await localDb.getOverlay('independent-payment-command');
    const beforeSnapshot = await localDb.getMutationSnapshot('independent-payment-command');

    await reconcileAcceptedBusinessDay({
      commandId: 'recovered-day-command',
      actorAdminId: 'admin-1',
      commandType: 'OPEN_DAY',
      aggregateType: 'business_days',
      aggregateId: 'local-day-id',
      payload: { id: 'local-day-id', businessDate: '2026-12-26' },
      status: 'accepted',
      createdAt: '2026-12-26T06:00:00.000Z',
    } as any, {
      success: true,
      result: { businessDayId: 'server-day-id' },
      rpcReached: true,
    });

    expect(await localDb.getOutbox('independent-payment-command')).toEqual(beforeOutbox);
    expect(await localDb.getHistoryByCommandId('independent-payment-command')).toEqual(beforeHistory);
    expect(await localDb.getOverlay('independent-payment-command')).toEqual(beforeOverlay);
    expect(await localDb.getMutationSnapshot('independent-payment-command')).toEqual(beforeSnapshot);
    expect(await localDb.getOutbox('other-account-payment-command')).toEqual(beforeOtherAccountPayment);
  });

  it('fails closed when another admin has an outbox command referencing the same day ID', async () => {
    const engine = new SyncEngine({
      pushCommand: async (): Promise<SyncCommandResponse> => ({ success: true, rpcReached: true }),
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    });
    await engine.queueCommand(
      'foreign-account-order',
      'CREATE_ORDER',
      'orders',
      'foreign-order-id',
      { id: 'foreign-order-id', dayId: 'local-day-id', customerId: 'foreign-customer' },
      'device-2',
      'admin-2'
    );

    await expect(reconcileAcceptedBusinessDay({
      commandId: 'recovered-day-command',
      actorAdminId: 'admin-1',
      commandType: 'OPEN_DAY',
      aggregateType: 'business_days',
      aggregateId: 'local-day-id',
      payload: { id: 'local-day-id', businessDate: '2026-12-26' },
      status: 'accepted',
      createdAt: '2026-12-26T06:00:00.000Z',
    } as any, {
      success: true,
      result: { businessDayId: 'server-day-id' },
      rpcReached: true,
    })).rejects.toThrow('BUSINESS_DAY_ID_CROSSES_ACCOUNT_BOUNDARY');

    expect(await localDb.get('businessDays', 'local-day-id')).toBeTruthy();
    expect(await localDb.get('businessDays', 'server-day-id')).toBeNull();
    expect(await localDb.getOutbox('foreign-account-order')).toMatchObject({
      actorAdminId: 'admin-2',
      payload: { dayId: 'local-day-id' },
    });
  });

  it('does not remove another offline day creator dependency just because its business date matches', async () => {
    await localDb.set('businessDays', 'other-local-day-id', {
      id: 'other-local-day-id',
      businessDate: '2026-12-26',
      isClosed: false,
      createdAt: '2026-12-26T06:01:00.000Z',
      updatedAt: '2026-12-26T06:01:00.000Z',
      version: 1,
    });
    resetStoreMemory();
    await ensureStoreHydrated();

    const engine = new SyncEngine({
      pushCommand: async (): Promise<SyncCommandResponse> => ({ success: true, rpcReached: true }),
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    });
    await engine.queueCommand(
      'open-original-day-command',
      'OPEN_DAY',
      'business_days',
      'local-day-id',
      { id: 'local-day-id', businessDate: '2026-12-26' },
      'device-1',
      'admin-1'
    );
    await engine.queueCommand(
      'open-other-day-command',
      'OPEN_DAY',
      'business_days',
      'other-local-day-id',
      { id: 'other-local-day-id', businessDate: '2026-12-26' },
      'device-2',
      'admin-1'
    );
    await engine.queueCommand(
      'other-day-order-command',
      'CREATE_ORDER',
      'orders',
      'other-order-id',
      { id: 'other-order-id', dayId: 'other-local-day-id', customerId: 'customer-1' },
      'device-2',
      'admin-1',
      undefined,
      { dependencyCommandId: 'open-other-day-command' }
    );

    await reconcileAcceptedBusinessDay({
      commandId: 'open-original-day-command',
      actorAdminId: 'admin-1',
      commandType: 'OPEN_DAY',
      aggregateType: 'business_days',
      aggregateId: 'local-day-id',
      payload: { id: 'local-day-id', businessDate: '2026-12-26' },
      status: 'accepted',
      createdAt: '2026-12-26T06:00:00.000Z',
    } as any, {
      success: true,
      result: { businessDayId: 'server-day-id' },
      rpcReached: true,
    });

    const otherOrder = await localDb.getOutbox('other-day-order-command');
    expect(otherOrder?.payload).toMatchObject({ dayId: 'other-local-day-id' });
    expect(otherOrder?.dependencyCommandId).toBe('open-other-day-command');
    expect((await localDb.getHistoryByCommandId('other-day-order-command'))?.dependencyCommandId)
      .toBe('open-other-day-command');
    expect((await localDb.getOutbox('open-other-day-command'))?.status).toBe('pending');
  });

  it('does not rewrite another admin account queue, overlays, or snapshots', async () => {
    const engine = new SyncEngine({
      pushCommand: async (): Promise<SyncCommandResponse> => ({ success: true, rpcReached: true }),
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    });
    await engine.queueCommand(
      'open-day-command',
      'OPEN_DAY',
      'business_days',
      'local-day-id',
      { id: 'local-day-id', businessDate: '2026-12-26' },
      'device-1',
      'admin-1'
    );
    await engine.queueCommand(
      'other-account-open-day-command',
      'OPEN_DAY',
      'business_days',
      'local-day-id',
      { id: 'local-day-id', businessDate: '2026-12-26' },
      'device-2',
      'admin-2'
    );
    await engine.queueCommand(
      'other-account-order-command',
      'CREATE_ORDER',
      'orders',
      'other-order-id',
      { id: 'other-order-id', dayId: 'local-day-id', customerId: 'customer-2' },
      'device-2',
      'admin-2',
      undefined,
      { dependencyCommandId: 'other-account-open-day-command' }
    );

    const otherOrder = await localDb.getOutbox('other-account-order-command');
    otherOrder!.status = 'blocked';
    otherOrder!.lastError = 'MISSING_BUSINESS_DAY: local-day-id';
    await localDb.saveOutbox(otherOrder!);
    const otherHistory = await localDb.getHistoryByCommandId('other-account-order-command');
    otherHistory!.state = 'BLOCKED';
    otherHistory!.errorClass = 'MISSING_BUSINESS_DAY';
    otherHistory!.errorMessage = otherOrder!.lastError;
    await localDb.saveHistory(otherHistory!);

    await localDb.saveOverlay({
      commandId: 'other-account-order-command',
      mutationKey: 'order:other-order-id',
      entityType: 'orders',
      entityId: 'other-order-id',
      operation: 'CREATE',
      entityPayload: { id: 'other-order-id', dayId: 'local-day-id', customerId: 'customer-2' },
      sequence: await localDb.getNextSequence(),
      createdAt: '2026-12-26T06:05:00.000Z',
      status: 'PENDING',
    });
    await localDb.saveMutationSnapshot({
      commandId: 'other-account-order-command',
      createdAt: '2026-12-26T06:05:00.000Z',
      records: [{
        table: 'orders',
        id: 'other-order-id',
        existed: false,
        data: { id: 'other-order-id', dayId: 'local-day-id' },
      }],
    });

    const openDay = await localDb.getOutbox('open-day-command');
    await expect(reconcileAcceptedBusinessDay(openDay!, {
      success: true,
      result: { businessDayId: 'server-day-id' },
      rpcReached: true,
    })).rejects.toThrow('BUSINESS_DAY_ID_CROSSES_ACCOUNT_BOUNDARY');

    expect(await localDb.get('businessDays', 'local-day-id')).toBeTruthy();
    expect(await localDb.get('businessDays', 'server-day-id')).toBeNull();
    expect(await localDb.getOutbox('other-account-order-command')).toMatchObject({
      actorAdminId: 'admin-2',
      status: 'blocked',
      lastError: 'MISSING_BUSINESS_DAY: local-day-id',
      payload: { dayId: 'local-day-id' },
      dependencyCommandId: 'other-account-open-day-command',
    });
    expect(await localDb.getOverlay('other-account-order-command')).toMatchObject({
      entityPayload: { dayId: 'local-day-id' },
    });
    expect((await localDb.getMutationSnapshot('other-account-order-command'))?.records?.[0].data)
      .toMatchObject({ dayId: 'local-day-id' });
  });

  it('does not mark a server-accepted day as reconciled when the active account changes', async () => {
    const session = JSON.parse(localStorage.getItem('app_auth_session') || '{}');
    localStorage.setItem('app_auth_session', JSON.stringify({ ...session, userId: 'admin-2' }));

    await expect(reconcileAcceptedBusinessDay({
      commandId: 'open-day-command',
      actorAdminId: 'admin-1',
      commandType: 'OPEN_DAY',
      aggregateType: 'business_days',
      aggregateId: 'local-day-id',
      payload: { id: 'local-day-id', businessDate: '2026-12-26' },
      status: 'syncing',
      createdAt: '2026-12-26T06:00:00.000Z',
    } as any, {
      success: true,
      result: { businessDayId: 'server-day-id' },
      rpcReached: true,
    })).rejects.toThrow('ACTIVE_ACCOUNT_CHANGED_DURING_DAY_RECONCILIATION');

    expect(await localDb.get('businessDays', 'local-day-id')).toBeTruthy();
    expect(await localDb.get('businessDays', 'server-day-id')).toBeNull();
    expect(await localDb.get('orders', 'local-order-id')).toMatchObject({ dayId: 'local-day-id' });
  });

  it('does not release dependent orders while the recovered OPEN_DAY creator is only pending', async () => {
    const now = '2026-12-26T06:00:00.000Z';
    await localDb.saveOutbox({
      commandId: 'pending-day-creator',
      commandType: 'OPEN_DAY',
      aggregateType: 'business_days',
      aggregateId: 'local-day-id',
      payload: { id: 'local-day-id', businessDate: '2026-12-26' },
      createdAt: now,
      deviceId: 'device-1',
      actorAdminId: 'admin-1',
      status: 'pending',
      retryCount: 0,
    });
    await localDb.saveOutbox({
      commandId: 'dependent-order-command',
      commandType: 'CREATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'local-order-id',
      payload: { id: 'local-order-id', dayId: 'local-day-id', customerId: 'customer-1' },
      createdAt: now,
      deviceId: 'device-1',
      actorAdminId: 'admin-1',
      status: 'blocked',
      retryCount: 1,
      lastError: 'MISSING_BUSINESS_DAY: local-day-id',
    });

    const result = await reconcileBusinessDayRecoveryAfterServerCheck({
      commandId: 'pending-day-creator',
      originalDayId: 'local-day-id',
      targetDayId: 'local-day-id',
      businessDate: '2026-12-26',
      actorAdminId: 'admin-1',
      authoritativeDay: null,
    });

    expect(result.serverAccepted).toBe(false);
    expect(await localDb.get('orders', 'local-order-id')).toMatchObject({ dayId: 'local-day-id' });
    expect(await localDb.getOutbox('dependent-order-command')).toMatchObject({
      status: 'blocked',
      lastError: 'MISSING_BUSINESS_DAY: local-day-id',
    });

    const acceptedCreator = await localDb.getOutbox('pending-day-creator');
    acceptedCreator!.status = 'accepted';
    acceptedCreator!.serverProcessedAt = now;
    await localDb.saveOutbox(acceptedCreator!);
    await expect(reconcileBusinessDayRecoveryAfterServerCheck({
      commandId: 'pending-day-creator',
      originalDayId: 'local-day-id',
      targetDayId: 'local-day-id',
      businessDate: '2026-12-26',
      actorAdminId: 'admin-1',
      authoritativeDay: null,
    })).rejects.toThrow('RECOVERY_DAY_CREATOR_ACCEPTED_REQUIRES_AUTHORITATIVE_RECHECK');
    expect(await localDb.getOutbox('dependent-order-command')).toMatchObject({ status: 'blocked' });
  });

  it('releases dependent orders only after the real OPEN_DAY server response is accepted', async () => {
    const pushed: string[] = [];
    const engine = new SyncEngine({
      pushCommand: async (request: SyncCommandRequest): Promise<SyncCommandResponse> => {
        pushed.push(request.commandType);
        if (request.commandType === 'OPEN_DAY') {
          return {
            success: true,
            result: { businessDayId: 'server-day-id' },
            rpcReached: true,
          };
        }
        return { success: true, rpcReached: true };
      },
      pullChanges: async (cursor: number): Promise<SyncPullResponse> => ({
        changes: [],
        latestSequence: cursor,
        serverResetGeneration: 1,
      }),
    });
    engine.onCommandAccepted = reconcileAcceptedBusinessDay;

    await engine.queueCommand(
      'open-day-command',
      'OPEN_DAY',
      'business_days',
      'local-day-id',
      { id: 'local-day-id', businessDate: '2026-12-26' },
      'device-1',
      'admin-1'
    );
    await engine.queueCommand(
      'create-order-command',
      'CREATE_ORDER',
      'orders',
      'local-order-id',
      { id: 'local-order-id', dayId: 'local-day-id', customerId: 'customer-1' },
      'device-1',
      'admin-1'
    );

    const blockedOrder = await localDb.getOutbox('create-order-command');
    blockedOrder!.status = 'blocked';
    blockedOrder!.lastError = 'MISSING_BUSINESS_DAY: local-day-id';
    await localDb.saveOutbox(blockedOrder!);
    const blockedHistory = await localDb.getHistoryByCommandId('create-order-command');
    blockedHistory!.state = 'BLOCKED';
    blockedHistory!.errorClass = 'MISSING_BUSINESS_DAY';
    blockedHistory!.errorMessage = blockedOrder!.lastError;
    await localDb.saveHistory(blockedHistory!);

    await engine.synchronize();

    expect(pushed).toEqual(['OPEN_DAY', 'CREATE_ORDER']);
    expect(await localDb.getOutbox('open-day-command')).toMatchObject({ status: 'accepted' });
    expect(await localDb.getOutbox('create-order-command')).toMatchObject({
      status: 'accepted',
      payload: { dayId: 'server-day-id' },
    });
    expect(await localDb.get('orders', 'local-order-id')).toMatchObject({ dayId: 'server-day-id' });
  });

});
