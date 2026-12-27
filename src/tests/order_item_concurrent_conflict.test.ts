/**
 * Multi-Device Same-Order-Item Concurrent Conflict Integration & Regression Suite
 * Tests concurrent update conflicts on the same Order Item across independent client device contexts.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { localDb } from '../infrastructure/localDb/localDb';
import { SyncEngine, ServerSyncTransport, SyncCommandRequest, SyncCommandResponse, SyncPullResponse, ChangeLogEntry } from '../infrastructure/sync/syncEngine';
import { initializeCanonicalSyncState, setTestAppAuthSession } from './utils/testSetup';
import { getTransientBinCredential, isBinRequiredOutboxCommand, setTransientBinCredential } from '../infrastructure/sync/binAuthorization';
import { authService } from '../services/auth/authService';

interface ServerOrderItem {
  id: string;
  orderId: string;
  deviceTypeId: string;
  status: 'charging' | 'delivered' | 'cancelled';
  totalPriceMinor: number;
  version: number;
  updatedAt: string;
}

interface ServerLedgerEntry {
  id: string;
  eventType: string;
  amountMinor: number;
  orderId: string;
  orderItemId: string;
  customerId: string;
  createdAt: string;
}

class AuthoritativeConcurrentServerTransport implements ServerSyncTransport {
  public serverItems = new Map<string, ServerOrderItem>();
  public serverLedger: ServerLedgerEntry[] = [];
  public changeLog: ChangeLogEntry[] = [];
  public currentSequence = 0;
  public processedCommands = new Map<string, SyncCommandResponse>();

  constructor() {
    // Initial seeded Order Item state: version = 5, status = 'charging'
    this.serverItems.set('item-555', {
      id: 'item-555',
      orderId: 'ord-100',
      deviceTypeId: 'dev-1',
      status: 'charging',
      totalPriceMinor: 3500,
      version: 5,
      updatedAt: '2026-09-25T10:00:00Z',
    });
  }

  async pushCommand(req: SyncCommandRequest): Promise<SyncCommandResponse> {
    if (this.processedCommands.has(req.commandId)) {
      return this.processedCommands.get(req.commandId)!;
    }

    const item = this.serverItems.get(req.payload && (req.payload as any).orderItemId ? (req.payload as any).orderItemId : 'item-555');
    if (!item) {
      const resp: SyncCommandResponse = {
        success: false,
        error: 'Item not found on server [404]',
        httpStatus: 404,
        rpcReached: true,
      };
      this.processedCommands.set(req.commandId, resp);
      return resp;
    }

    const expectedVersion = req.expectedVersion;
    if (expectedVersion !== undefined && expectedVersion !== item.version) {
      const conflictResp: SyncCommandResponse = {
        success: false,
        error: `VERSION_CONFLICT [409]: Aggregate version mismatch on order item ${item.id}. Expected version ${expectedVersion}, current server version is ${item.version}`,
        code: 'VERSION_CONFLICT',
        errorClass: 'CONFLICT',
        failureStage: 'RPC',
        httpStatus: 409,
        rpcReached: true,
      };
      this.processedCommands.set(req.commandId, conflictResp);
      return conflictResp;
    }

    if (req.commandType === 'DELIVER_ORDER_ITEM') {
      item.status = 'delivered';
      item.version += 1;
      item.updatedAt = new Date().toISOString();

      this.serverLedger.push({
        id: `ledg-del-${req.commandId}`,
        eventType: 'ORDER_ITEM_CHARGE',
        amountMinor: -item.totalPriceMinor,
        orderId: item.orderId,
        orderItemId: item.id,
        customerId: 'cust-1',
        createdAt: item.updatedAt,
      });

      this.currentSequence += 1;
      this.changeLog.push({
        sequenceId: this.currentSequence,
        entityType: 'order_items',
        entityId: item.id,
        action: 'UPDATE',
        payload: { ...item },
        changedAt: item.updatedAt,
      });

      const successResp: SyncCommandResponse = {
        success: true,
        serverVersion: item.version,
        rpcReached: true,
      };
      this.processedCommands.set(req.commandId, successResp);
      return successResp;
    }

    if (req.commandType === 'CANCEL_ORDER_ITEM') {
      item.status = 'cancelled';
      item.version += 1;
      item.updatedAt = new Date().toISOString();

      this.currentSequence += 1;
      this.changeLog.push({
        sequenceId: this.currentSequence,
        entityType: 'order_items',
        entityId: item.id,
        action: 'UPDATE',
        payload: { ...item },
        changedAt: item.updatedAt,
      });

      const successResp: SyncCommandResponse = {
        success: true,
        serverVersion: item.version,
        rpcReached: true,
      };
      this.processedCommands.set(req.commandId, successResp);
      return successResp;
    }

    const fallbackResp: SyncCommandResponse = { success: true, serverVersion: item.version + 1, rpcReached: true };
    this.processedCommands.set(req.commandId, fallbackResp);
    return fallbackResp;
  }

  async pullChanges(cursor: number): Promise<SyncPullResponse> {
    const relevant = this.changeLog.filter((c) => c.sequenceId > cursor);
    return {
       changes: relevant,
       latestSequence: this.currentSequence,
       serverResetGeneration: 1,
    };
  }
}

describe('Multi-Device Same-Order-Item Concurrent Conflict Integration Suite', () => {
  let serverTransport: AuthoritativeConcurrentServerTransport;
  let engineA: SyncEngine;
  let engineB: SyncEngine;

  beforeEach(async () => {
    vi.useRealTimers();
    serverTransport = new AuthoritativeConcurrentServerTransport();
    await localDb.clear();
    await authService.logout();
    await initializeCanonicalSyncState();
    setTestAppAuthSession();
    const session = JSON.parse(localStorage.getItem('app_auth_session') || '{}');
    localStorage.setItem('app_auth_session', JSON.stringify({ ...session, userId: 'admin_1' }));
    vi.restoreAllMocks();
    vi.spyOn(authService, 'getCurrentSession').mockImplementation(async () => {
      const stored = JSON.parse(localStorage.getItem('app_auth_session') || '{}');
      return stored.userId ? stored as any : null;
    });
    await localDb.setSyncState({
      table: 'global',
      lastAppliedChangeSequence: 0,
      lastPulledAt: '2026-12-26T06:00:00.000Z',
      resetGeneration: 1,
      status: 'READY',
    });
    await localDb.set('orders', 'ord-100', {
      id: 'ord-100',
      customerId: 'cust-1',
      businessDayId: 'day-1',
      status: 'charging',
      version: 5,
      createdAt: '2026-09-25T09:00:00Z',
      updatedAt: '2026-09-25T10:00:00Z',
    });
    await localDb.set('orderItems', 'item-555', {
      id: 'item-555',
      orderId: 'ord-100',
      deviceTypeId: 'dev-1',
      itemSequence: 1,
      status: 'charging',
      totalPriceMinor: 3500,
      version: 5,
      createdAt: '2026-09-25T10:00:00Z',
      updatedAt: '2026-09-25T10:00:00Z',
    });

    engineA = new SyncEngine(serverTransport);
    engineB = new SyncEngine(serverTransport);
  });

  it('DELIVER wins; stale CANCEL conflicts without financial pollution', async () => {
    const targetItemId = 'item-555';
    const initialExpectedVersion = 5;
    const cmdDeliverId = 'cmd-devA-deliver-01';

    setTransientBinCredential(cmdDeliverId, 'admin_1', '1234');
    await engineA.queueCommand(
      cmdDeliverId,
      'DELIVER_ORDER_ITEM',
      'order_items',
      targetItemId,
      { orderItemId: targetItemId, orderId: 'ord-100', bin: '1234', resetGeneration: 1 },
      'device_A_phone',
      'admin_1',
      initialExpectedVersion
    );

    const syncResA = await engineA.synchronize();
    expect(syncResA.pushed).toBe(1);
    expect((await localDb.getOutbox(cmdDeliverId))?.status).toBe('accepted');
    expect(serverTransport.serverItems.get(targetItemId)).toMatchObject({ version: 6, status: 'delivered' });
    expect(serverTransport.serverLedger).toHaveLength(1);
    expect(serverTransport.serverLedger[0]).toMatchObject({ eventType: 'ORDER_ITEM_CHARGE', amountMinor: -3500 });

    // Simulate Device B's stale local version by submitting expectedVersion=5
    // after the server has already committed version 6 on Device A.
    const cmdCancelId = 'cmd-devB-cancel-02';
    setTransientBinCredential(cmdCancelId, 'admin_2', '1234');
    await engineB.queueCommand(
      cmdCancelId,
      'CANCEL_ORDER_ITEM',
      'order_items',
      targetItemId,
      { orderItemId: targetItemId, orderId: 'ord-100', resetGeneration: 1 },
      'device_B_tablet',
      'admin_2',
      initialExpectedVersion
    );
    await authService.logout();
    setTestAppAuthSession();
    const activeSessionB = JSON.parse(localStorage.getItem('app_auth_session') || '{}');
    localStorage.setItem('app_auth_session', JSON.stringify({ ...activeSessionB, userId: 'admin_2' }));
    const syncResB = await engineB.synchronize();
    expect(syncResB.pushed).toBe(0);
    const cancelRecordB = await localDb.getOutbox(cmdCancelId);
    expect(cancelRecordB?.status).toBe('conflict');
    expect(cancelRecordB?.lastError).toContain('VERSION_CONFLICT');
    const historyB = await localDb.getHistoryByCommandId(cmdCancelId);
    expect(historyB?.state).toBe('CONFLICT');
    expect(historyB?.errorClass).toBe('CONFLICT');
    expect(historyB?.retryEligible).toBe(false);

    expect(serverTransport.changeLog).toHaveLength(1);
    expect(serverTransport.changeLog[0].payload).toMatchObject({ status: 'delivered', version: 6 });
    expect(serverTransport.serverLedger).toHaveLength(1);
  });

  it('CANCEL wins; stale DELIVER is rejected by server version check without creating a ledger entry', async () => {
    const targetItemId = 'item-555';
    const initialExpectedVersion = 5;
    const cmdCancelId = 'cmd-devB-cancel-win';

    await authService.logout();
    setTestAppAuthSession();
    const activeSessionadmin_2 = JSON.parse(localStorage.getItem('app_auth_session') || '{}');
    localStorage.setItem('app_auth_session', JSON.stringify({ ...activeSessionadmin_2, userId: 'admin_2' }));
    setTransientBinCredential(cmdCancelId, 'admin_2', '1234');
    await engineB.queueCommand(
      cmdCancelId,
      'CANCEL_ORDER_ITEM',
      'order_items',
      targetItemId,
      { orderItemId: targetItemId, orderId: 'ord-100', resetGeneration: 1 },
      'device_B_tablet',
      'admin_2',
      initialExpectedVersion
    );

    const syncResB = await engineB.synchronize();
    expect(syncResB.pushed).toBe(1);
    expect((await localDb.getOutbox(cmdCancelId))?.status).toBe('accepted');
    expect(serverTransport.serverItems.get(targetItemId)).toMatchObject({ version: 6, status: 'cancelled' });
    expect(serverTransport.serverLedger).toHaveLength(0);

    const cmdDeliverId = 'cmd-devA-deliver-lose';
    await authService.logout();
    setTestAppAuthSession();
    const activeSessionadmin_1 = JSON.parse(localStorage.getItem('app_auth_session') || '{}');
    localStorage.setItem('app_auth_session', JSON.stringify({ ...activeSessionadmin_1, userId: 'admin_1' }));
    // Install before enqueue in case a queue listener schedules immediate sync.
    setTransientBinCredential(cmdDeliverId, 'admin_1', '9999');
    await engineA.queueCommand(
      cmdDeliverId,
      'DELIVER_ORDER_ITEM',
      'order_items',
      targetItemId,
      { orderItemId: targetItemId, orderId: 'ord-100', requiresBinAuthorization: true, resetGeneration: 1 },
      'device_A_phone',
      'admin_1',
      initialExpectedVersion
    );
    setTransientBinCredential(cmdDeliverId, 'admin_1', '9999');
    expect(getTransientBinCredential(cmdDeliverId, 'admin_1')).toBe('9999');
    const queuedDeliver = await localDb.getOutbox(cmdDeliverId);
    expect(queuedDeliver?.actorAdminId).toBe('admin_1');
    expect(queuedDeliver?.status).toBe('pending');
    expect(queuedDeliver?.payload).not.toHaveProperty('bin');
    expect(queuedDeliver?.payload).toMatchObject({ requiresBinAuthorization: true });
    expect(getTransientBinCredential(queuedDeliver!.commandId, queuedDeliver!.actorAdminId)).toBe('9999');
    expect(isBinRequiredOutboxCommand(queuedDeliver!)).toBe(false);
    const syncResA = await engineA.synchronize();
    expect(syncResA.pushed).toBe(0);
    const deliverRecordA = await localDb.getOutbox(cmdDeliverId);
    expect(deliverRecordA?.status, String(deliverRecordA?.lastError || 'no stored error')).toBe('conflict');
    expect(deliverRecordA?.lastError).toContain('VERSION_CONFLICT');
    // The server receives the stale command, rejects it by expectedVersion,
    // and caches the rejection under the same idempotency key. No ledger write occurs.
    expect(serverTransport.processedCommands.has(cmdDeliverId)).toBe(true);

    expect(serverTransport.changeLog).toHaveLength(1);
    expect(serverTransport.changeLog[0].payload).toMatchObject({ status: 'cancelled', version: 6 });
    expect(serverTransport.serverLedger).toHaveLength(0);
  });
});
