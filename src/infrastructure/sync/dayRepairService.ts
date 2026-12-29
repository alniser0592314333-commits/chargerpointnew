import { localDb, OutboxRecord } from '../localDb/localDb';
import { authService } from '../../services/auth/authService';
import { invokeSupabaseRpc } from '../../services/supabase/client';
import { globalSyncBridge } from './syncBridge';
import { isMissingBusinessDayRecoveryItem } from './syncRecovery';

export interface DayRepairOrderCheck {
  orderId: string;
  expectedDayId: string;
  expectedItems: Array<{ id: string; deviceTypeId?: string; totalPriceMinor: number; hasCharger: boolean }>;
  expectedStatus?: string;
  expectedCustomerId?: string;
  expectedDisplayNumber?: number;
  expectedCustomerBalanceSnapshotMinor?: number;
  expectedNotes?: string | null;
  allowEmptyItems?: boolean;
}

const unwrap = (value: any) => Array.isArray(value) ? value[0] : value;

const describeDayRepairRpcError = (error: any): string => {
  if (!error) return 'Unknown Supabase RPC error';
  const parts = [
    error.code ? 'code=' + String(error.code) : '',
    error.message ? String(error.message) : typeof error === 'string' ? error : '',
    error.details ? 'details=' + String(error.details) : '',
    error.hint ? 'hint=' + String(error.hint) : '',
  ].filter(Boolean);
  return (parts.join(' | ') || 'Unknown Supabase RPC error').slice(0, 700);
};

export const isExplicitlyOpenBusinessDay = (day: any): boolean => {
  const status = String(day?.status || '').toUpperCase();
  const closedFlag = typeof day?.is_closed === 'boolean'
    ? day.is_closed
    : typeof day?.isClosed === 'boolean' ? day.isClosed : undefined;
  if (closedFlag === true || status === 'CLOSED') return false;
  return closedFlag === false || status === 'OPEN';
};


export interface RestoredBusinessDayResult {
  commandId: string;
  dayId: string;
  created: boolean;
  businessDay: Record<string, any>;
  serverProcessedAt: string;
  supersededCommandIds: string[];
}

/**
 * Performs the parent-day repair in one guarded server transaction.
 * The RPC is intentionally separate from OPEN_DAY: it can return an existing
 * open day, create only when absent, and refuses to reopen a closed day.
 */
export const restoreMissingBusinessDayOnServer = async (
  date: string,
  originalDayId: string,
  expectedAdminId: string,
  options: { commandId?: string; proposedDayId?: string } = {}
): Promise<RestoredBusinessDayResult> => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !originalDayId || !expectedAdminId) {
    throw new Error('INVALID_BUSINESS_DAY_REPAIR_INPUT');
  }

  const session = await authService.getCurrentSession();
  const activeAdminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
  if (!activeAdminId || activeAdminId !== expectedAdminId) {
    throw new Error('ACTIVE_ACCOUNT_CHANGED_DURING_BUSINESS_DAY_REPAIR');
  }

  const localDay = await localDb.get<any>('businessDays', originalDayId);
  const localDisplayNumberValue = Number(localDay?.displayNumber ?? localDay?.display_number ?? 0);
  const hasLocalDisplayNumber = Number.isSafeInteger(localDisplayNumberValue) && localDisplayNumberValue > 0;
  let displayNumber = hasLocalDisplayNumber ? localDisplayNumberValue : 1;

  const outbox = await localDb.listOutbox();
  const isFinancialCommand = (item: OutboxRecord): boolean => {
    const aggregateType = String(item.aggregateType || '').toLowerCase();
    return ['payments', 'payment', 'payment_allocations', 'paymentallocations', 'financial_ledger', 'financialledger'].includes(aggregateType)
      || /PAYMENT|LEDGER/i.test(item.commandType);
  };
  const hasForeignReference = outbox.some(item => {
    if (item.actorAdminId === expectedAdminId || isFinancialCommand(item)) return false;
    const payload = (item.payload || {}) as any;
    const explicitDayReference = [payload.dayId, payload.day_id, payload.businessDayId, payload.business_day_id]
      .some(value => String(value || '') === originalDayId);
    const isDayCommand = ['OPEN_DAY', 'CREATE_BUSINESS_DAY', 'CLOSE_DAY', 'CLOSE_BUSINESS_DAY', 'UPDATE_BUSINESS_DAY'].includes(item.commandType);
    const isDayAggregate = ['business_days', 'businessdays'].includes(String(item.aggregateType || '').toLowerCase());
    const aggregateReference = (isDayCommand || isDayAggregate) && String(item.aggregateId || '') === originalDayId;
    const payloadIdReference = isDayCommand &&
      String(payload.id || payload.businessDayId || payload.business_day_id || '') === originalDayId;
    return explicitDayReference || aggregateReference || payloadIdReference;
  });
  const creators = outbox.filter(item => {
    if (item.actorAdminId !== expectedAdminId ||
        !['OPEN_DAY', 'CREATE_BUSINESS_DAY'].includes(item.commandType)) return false;
    const payload = (item.payload || {}) as any;
    const payloadId = String(payload.id || payload.businessDayId || payload.business_day_id || '');
    const aggregateId = String(item.aggregateId || '');
    if (payloadId !== originalDayId && aggregateId !== originalDayId) return false;
    return true;
  });

  const creatorReconciliations = await Promise.all(creators.map(async item => ({
    current: await localDb.getOutbox(item.commandId),
    history: await localDb.getHistoryByCommandId(item.commandId),
    commandId: item.commandId,
  })));

  if (localDay) {
    const localDate = String(localDay.businessDate || localDay.business_date || '');
    if (localDate && localDate !== date) throw new Error('LOCAL_BUSINESS_DAY_DATE_MISMATCH');
    if (localDay.isClosed === true || localDay.is_closed === true || String(localDay.status || '').toUpperCase() === 'CLOSED') {
      throw new Error('LOCAL_BUSINESS_DAY_IS_CLOSED; repair will not create or reopen it automatically.');
    }
  }
  if (hasForeignReference) throw new Error('BUSINESS_DAY_ID_CROSSES_ACCOUNT_BOUNDARY');
  for (const creator of creators) {
    const payload = (creator.payload || {}) as any;
    const creatorDate = String(payload.businessDate || payload.business_date || payload.date || '');
    if (creatorDate !== date) throw new Error('DAY_CREATOR_DATE_MISMATCH: ' + creator.commandId);
  }

  if (!hasLocalDisplayNumber && creators.length > 0) {
    const creatorDisplayNumber = Number(((creators[0].payload || {}) as any).displayNumber);
    if (Number.isSafeInteger(creatorDisplayNumber) && creatorDisplayNumber > 0) displayNumber = creatorDisplayNumber;
  }

  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(originalDayId);
  const serverDayId = isUuid ? originalDayId : (options.proposedDayId || crypto.randomUUID());
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(serverDayId)) {
    throw new Error('INVALID_PROPOSED_BUSINESS_DAY_UUID');
  }
  if (!isUuid && creators.length > 0) {
    throw new Error('LOCAL_DAY_ID_IS_NOT_A_UUID_BUT_HAS_EXISTING_OPEN_DAY_COMMANDS; manual reconciliation is required.');
  }

  const commandId = options.commandId || crypto.randomUUID();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(commandId)) {
    throw new Error('INVALID_BUSINESS_DAY_REPAIR_COMMAND_ID');
  }
  const supersededOpenDayCommands = creators.map(item => ({
    commandId: item.commandId,
    commandType: item.commandType,
    aggregateId: item.aggregateId || null,
    resetGeneration: item.resetGeneration ?? null,
    expectedVersion: item.expectedVersion ?? null,
    payload: item.payload || {},
  }));

  // Only hold legacy OPEN_DAY creators after every local safety check has
  // passed. Earlier validation failures must leave the Outbox untouched. Once
  // the RPC is about to run, holding prevents a background OPEN_DAY upsert from
  // racing the idempotent repair transaction if the network response is lost.
  if (creatorReconciliations.length > 0) {
    await localDb.runTransaction(['outbox', 'syncHistory'], 'readwrite', tx => {
      for (const entry of creatorReconciliations) {
        const current = entry.current;
        if (!current || current.actorAdminId !== expectedAdminId || current.status === 'accepted') continue;
        localDb.saveOutboxWithTx(tx, {
          ...current,
          status: 'blocked',
          lastError: 'BUSINESS_DAY_REPAIR_IN_PROGRESS',
          nextRetryAt: undefined,
        });
      }
    });
  }

  const { data, error } = await invokeSupabaseRpc<any>('restore_missing_business_day_for_repair', {
    p_command_id: commandId,
    p_payload: {
      id: serverDayId,
      businessDate: date,
      displayNumber,
      _expectedActorAdminId: expectedAdminId,
      supersededOpenDayCommands,
    },
  });
  if (error) throw new Error('تعذر تنفيذ ترميم اليوم على قاعدة البيانات: ' + describeDayRepairRpcError(error));

  const response = unwrap(data);
  if (response?.success !== true) {
    throw new Error(response?.error || response?.message || 'لم تؤكد قاعدة البيانات نجاح ترميم اليوم.');
  }
  const result = unwrap(response.result);
  const businessDay = result?.businessDay;
  const dayId = String(result?.businessDayId || businessDay?.id || '');
  const businessDate = String(businessDay?.business_date || businessDay?.businessDate || '');
  const serverProcessedAt = String(response?.serverProcessedAt || '');
  if (!dayId || businessDate !== date || !serverProcessedAt || !isExplicitlyOpenBusinessDay(businessDay)) {
    throw new Error('أعاد الخادم نتيجة غير مكتملة أو لم يثبت أن اليوم مفتوح؛ لم نبدأ مزامنة الطلبات.');
  }

  const verifiedSession = await authService.getCurrentSession();
  if (String((verifiedSession as any)?.userId ?? (verifiedSession as any)?.id ?? '') !== expectedAdminId) {
    throw new Error('تغير الحساب بعد ترميم اليوم؛ لم نعتمد نتيجة العملية.');
  }

  // The RPC transaction either verified each prior creator's idempotency row
  // or inserted a safe superseded result for it. Reflect that server proof in
  // the local queue so an old OPEN_DAY cannot remain visibly pending.
  const completedAt = new Date().toISOString();
  await localDb.runTransaction(['outbox', 'syncHistory'], 'readwrite', tx => {
    for (const entry of creatorReconciliations) {
      const current = entry.current;
      if (!current || current.actorAdminId !== expectedAdminId) continue;
      localDb.saveOutboxWithTx(tx, {
        ...current,
        status: 'accepted',
        lastError: undefined,
        nextRetryAt: undefined,
        serverProcessedAt,
      });
      if (entry.history) {
        localDb.saveHistoryWithTx(tx, {
          ...entry.history,
          state: 'SUCCESS',
          updatedAt: completedAt,
          completedAt: serverProcessedAt,
          errorClass: undefined,
          errorMessage: undefined,
          errorDetails: undefined,
          errorHint: undefined,
          failureStage: undefined,
          retryEligible: undefined,
          nextRetryAt: undefined,
          rpcReached: true,
        });
      }
    }
  });

  return {
    commandId,
    dayId,
    created: result.created === true,
    businessDay,
    serverProcessedAt,
    supersededCommandIds: creators.map(item => item.commandId),
  };
};

export const readAuthoritativeSyncCollection = async (entityType: string): Promise<any[]> => {
  const { data: manifestData, error: manifestError } = await invokeSupabaseRpc<any>('begin_sync_bootstrap', {});
  if (manifestError) throw new Error('تعذر التحقق من قاعدة البيانات الأصلية: ' + describeDayRepairRpcError(manifestError));
  const manifest = unwrap(manifestData);
  if (Number(manifest?.schema_version) !== 2 || typeof manifest?.admin_id !== 'string' || !manifest.admin_id) {
    throw new Error('استجابة تعريف قاعدة البيانات غير صالحة.');
  }
  const session = await authService.getCurrentSession();
  const activeAdminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
  if (!activeAdminId || activeAdminId !== manifest.admin_id) throw new Error('الحساب الحالي لا يطابق الحساب الذي أجاب عنه الخادم.');
  const rows: any[] = [];
  let cursor: string | null = null;
  for (let pageNo = 0; pageNo < 10000; pageNo++) {
    const beforePageSession = await authService.getCurrentSession();
    if (String((beforePageSession as any)?.userId ?? (beforePageSession as any)?.id ?? '') !== activeAdminId) {
      throw new Error('تغير الحساب أثناء قراءة البيانات الأصلية؛ أوقفنا التحقق.');
    }
    const { data, error } = await invokeSupabaseRpc<any>('read_sync_bootstrap_page', {
      p_entity_type: entityType, p_after_id: cursor, p_limit: 500,
    });
    if (error) throw new Error('تعذرت قراءة ' + entityType + ' من قاعدة البيانات الأصلية: ' + describeDayRepairRpcError(error));
    const afterPageSession = await authService.getCurrentSession();
    if (String((afterPageSession as any)?.userId ?? (afterPageSession as any)?.id ?? '') !== activeAdminId) {
      throw new Error('تغير الحساب أثناء قراءة البيانات الأصلية؛ لم نستخدم نتيجة الطلب.');
    }
    const page = unwrap(data);
    if (!page || page.entity_type !== entityType || !Array.isArray(page.rows) || typeof page.has_more !== 'boolean') {
      throw new Error('استجابة ' + entityType + ' من الخادم غير مكتملة.');
    }
    rows.push(...page.rows);
    if (!page.has_more) return rows;
    const next = typeof page.next_cursor === 'string' ? page.next_cursor : null;
    if (!next || next === cursor || page.rows.length !== 500) throw new Error('توقف ترقيم صفحات ' + entityType + ' بشكل غير آمن.');
    cursor = next;
  }
  throw new Error('تجاوزت قراءة ' + entityType + ' الحد الآمن للصفحات.');
};

export const orderIdForCommand = (item: OutboxRecord, localOrderItems: any[] = []): string => {
  const payload = (item.payload || {}) as any;
  const directOrderId = String(payload.orderId || payload.order_id ||
    (item.aggregateType === 'orders' ? item.aggregateId : '') ||
    (item.commandType === 'CREATE_ORDER' ? item.aggregateId : ''));
  if (directOrderId) return directOrderId;
  if (item.commandType === 'ADD_ORDER_ITEM' && item.aggregateType === 'order_items') {
    const localItem = localOrderItems.find(row => String(row.id) === String(item.aggregateId));
    return String(localItem?.orderId || localItem?.order_id || '');
  }
  return '';
};

export const isOrderCreationCommand = (item: OutboxRecord): boolean =>
  item.commandType === 'CREATE_ORDER' || item.commandType === 'ADD_ORDER_ITEM';

/**
 * A narrowly-scoped offline charger-selection edit is safe to replay as part
 * of structural day recovery. The server RPC checks expectedVersion and only
 * permits edits to undelivered, financially-unrecognized items; it recalculates
 * the authoritative charge. Any extra field (manual price, status, discount,
 * cancellation, etc.) keeps the command out of automatic day repair.
 */
export const isSafeDayRepairItemUpdate = (item: OutboxRecord): boolean => {
  if (item.commandType !== 'UPDATE_ORDER_ITEM' ||
      !['order_items', 'orderitems'].includes(String(item.aggregateType || '').toLowerCase())) return false;
  const payload = item.payload && typeof item.payload === 'object' && !Array.isArray(item.payload)
    ? item.payload as Record<string, unknown>
    : {};
  const allowedKeys = new Set([
    'id', 'itemId', 'item_id', 'orderItemId', 'order_item_id',
    'orderId', 'order_id', 'deviceTypeId', 'device_type_id',
    'hasCharger', 'has_charger', 'expectedVersion', 'expected_version',
    'resetGeneration', 'reset_generation',
  ]);
  if (Object.keys(payload).some(key => !allowedKeys.has(key))) return false;
  const itemIds = [payload.id, payload.itemId, payload.item_id, payload.orderItemId, payload.order_item_id]
    .filter(value => value !== undefined && value !== null && String(value).trim() !== '')
    .map(String);
  const orderId = String(payload.orderId || payload.order_id || '');
  const deviceTypeId = String(payload.deviceTypeId || payload.device_type_id || '');
  const hasCharger = payload.hasCharger ?? payload.has_charger;
  const expectedVersion = Number(payload.expectedVersion ?? payload.expected_version);
  const resetGeneration = Number(payload.resetGeneration ?? payload.reset_generation ?? item.resetGeneration);
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return Boolean(
    itemIds.length > 0 &&
    itemIds.every(id => id === itemIds[0] && uuidPattern.test(id)) &&
    uuidPattern.test(orderId) &&
    uuidPattern.test(deviceTypeId) &&
    typeof hasCharger === 'boolean' &&
    Number.isSafeInteger(expectedVersion) && expectedVersion > 0 &&
    Number.isSafeInteger(resetGeneration) && resetGeneration > 0
  );
};

export const isDayRepairOrderCommand = (item: OutboxRecord): boolean =>
  isOrderCreationCommand(item) || isSafeDayRepairItemUpdate(item);

/**
 * The repair worker sends order creation, item-add, and only the narrowly
 * validated charger-selection edit above. Delivery, cancellation, arbitrary
 * edits and price overrides remain outside automatic repair.
 */
export const findPendingUnsupportedDayOrderCommands = async (
  orderIds: string[],
  expectedAdminId: string
): Promise<OutboxRecord[]> => {
  if (!orderIds.length || !expectedAdminId) return [];
  const selectedOrderIds = new Set(orderIds);
  const [outbox, localItems] = await Promise.all([
    localDb.listOutbox(),
    localDb.list<any>('orderItems'),
  ]);
  const selectedItemToOrder = new Map<string, string>();
  for (const item of localItems) {
    const itemId = String(item?.id || '');
    const orderId = String(item?.orderId || item?.order_id || '');
    if (itemId && selectedOrderIds.has(orderId)) selectedItemToOrder.set(itemId, orderId);
  }
  return outbox.filter(record => {
    if (record.status === 'accepted') return false;
    const aggregateType = String(record.aggregateType || '').toLowerCase();
    if (!['orders', 'order', 'order_items', 'orderitems'].includes(aggregateType)) return false;
    const payload = (record.payload || {}) as any;
    const payloadOrderId = String(payload.orderId || payload.order_id || '');
    const payloadItemId = String(payload.itemId || payload.orderItemId || payload.order_item_id || '');
    const aggregateId = String(record.aggregateId || '');
    const belongsToSelectedOrder = selectedOrderIds.has(payloadOrderId) ||
      ((aggregateType === 'orders' || aggregateType === 'order') && selectedOrderIds.has(aggregateId)) ||
      selectedOrderIds.has(selectedItemToOrder.get(payloadItemId) || selectedItemToOrder.get(aggregateId) || '');
    if (!belongsToSelectedOrder) return false;
    // Never silently ignore an operation created by another admin account.
    if (record.actorAdminId !== expectedAdminId) return true;
    return !isDayRepairOrderCommand(record);
  });
};

export const getPayloadDayId = (item: OutboxRecord): string => {
  const payload = (item.payload || {}) as any;
  return String(payload.dayId || payload.day_id || payload.businessDayId || payload.business_day_id || '');
};

export const resolveRepairOrderId = orderIdForCommand;

export const resolveRepairDayId = (item: OutboxRecord, localOrders: any[], localOrderItems: any[] = []): string => {
  const payloadDayId = getPayloadDayId(item);
  if (payloadDayId) return payloadDayId;
  const orderId = resolveRepairOrderId(item, localOrderItems);
  const localOrder = localOrders.find(order => String(order.id) === orderId);
  const localDayId = String(localOrder?.dayId || localOrder?.day_id || '');
  return localDayId || 'unresolved:' + (orderId || item.commandId);
};

export const isMissingDayCommand = (
  item: OutboxRecord,
  history: any,
  outboxById: Map<string, OutboxRecord>,
  localOrders: any[],
  localOrderItems: any[] = []
): boolean => {
  if (!isOrderCreationCommand(item)) return false;
  if (isMissingBusinessDayRecoveryItem(item, history)) return true;
  if (item.status === 'accepted') return false;
  const payload = (item.payload || {}) as any;
  const orderId = resolveRepairOrderId(item, localOrderItems);
  const localOrder = localOrders.find(order => String(order.id) === orderId);
  const dayId = String(payload.dayId || payload.day_id || payload.businessDayId || payload.business_day_id || localOrder?.dayId || localOrder?.day_id || '');
  const dependencyIds = [
    item.dependencyCommandId,
    ...(item.dependencyCommandIds || []),
    ...((item.dependencies || []) as any[]).map(dependency => typeof dependency === 'string' ? dependency : dependency?.commandId),
  ].filter(Boolean).map(String);
  return Boolean(dayId) && dependencyIds.some(dependencyId => {
    const parent = outboxById.get(dependencyId);
    if (!parent || !['OPEN_DAY', 'CREATE_BUSINESS_DAY'].includes(parent.commandType)) return false;
    const parentPayload = (parent.payload || {}) as any;
    return String(parentPayload.id || parentPayload.businessDayId || parent.aggregateId || '') === dayId;
  });
};
export const createDayRepairSnapshot = (orders: any[]) => orders.map(order => ({
  id: String(order.id),
  customerId: String(order.customerId || ''),
  orderNumber: Number(order.orderNumber ?? order.displayNumber ?? 0),
  note: String(order.note ?? order.notes ?? ''),
  items: (Array.isArray(order.items) ? order.items : []).map((item: any) => ({
    id: String(item.id),
    deviceTypeId: String(item.deviceTypeId || ''),
    priceMinor: Number(item.priceMinor),
    hasCharger: item.hasCharger === true,
  })).sort((a: any, b: any) => a.id.localeCompare(b.id)),
})).sort((a, b) => a.id.localeCompare(b.id));

export const hasAcceptedDayCreatorEvidence = (outboxStatus?: string | null, historyState?: string | null): boolean => {
  const historySucceeded = ['SUCCESS', 'SUCCEEDED'].includes(String(historyState || '').toUpperCase());
  if (outboxStatus) return outboxStatus === 'accepted' && (!historyState || historySucceeded);
  return historySucceeded;
};

export const shouldVerifyOnlyRepairOrder = (completedOrderIds: unknown, orderId: string): boolean =>
  Array.isArray(completedOrderIds) && completedOrderIds.includes(orderId);

export const matchesExpectedOrderItems = (
  serverRows: any[],
  orderId: string,
  expectedItems: Array<{ id: string; deviceTypeId?: string; totalPriceMinor: number; hasCharger: boolean }>,
  allowEmptyItems = false
): boolean => {
  const actualItems = serverRows.filter(row =>
    String(row.order_id || row.orderId || '') === orderId &&
    !row.deleted_at && !row.deletedAt &&
    String(row.status || '').toLowerCase() !== 'cancelled'
  );
  const actualItemsById = new Map(actualItems.map(row => [String(row.id || ''), row]));
  const expectedItemsById = new Map(expectedItems.map(item => [item.id, item]));
  return (expectedItems.length > 0 || (allowEmptyItems && actualItems.length === 0)) &&
    actualItems.length === expectedItems.length &&
    actualItemsById.size === expectedItems.length &&
    expectedItemsById.size === expectedItems.length &&
    expectedItems.every(expected => {
      const actual = actualItemsById.get(expected.id);
      if (!actual) return false;
      const actualPrice = Number(actual.total_price_minor ?? actual.totalPriceMinor);
      const actualHasCharger = actual.has_charger ?? actual.hasCharger;
      const actualDeviceTypeId = actual.device_type_id ?? actual.deviceTypeId;
      return Number.isSafeInteger(actualPrice) &&
        Number.isSafeInteger(expected.totalPriceMinor) &&
        actualPrice === expected.totalPriceMinor &&
        actualHasCharger === expected.hasCharger &&
        (!expected.deviceTypeId || String(actualDeviceTypeId || '') === expected.deviceTypeId);
    });
};


/**
 * Verifies the order-level identity and metadata that CREATE_ORDER writes to
 * public.orders. These checks complement the existing item-level verification.
 * If an expected field is supplied, a missing server field is a mismatch.
 */
export const matchesExpectedDayRepairOrder = (
  serverOrder: any,
  expected: DayRepairOrderCheck,
): boolean => {
  if (!serverOrder) return false;
  if (expected.expectedCustomerId !== undefined &&
      String(serverOrder.customer_id ?? serverOrder.customerId ?? '') !== expected.expectedCustomerId) return false;
  if (expected.expectedDisplayNumber !== undefined) {
    const actual = Number(serverOrder.display_number ?? serverOrder.displayNumber);
    if (!Number.isSafeInteger(actual) || actual !== expected.expectedDisplayNumber) return false;
  }
  if (expected.expectedCustomerBalanceSnapshotMinor !== undefined) {
    const actual = Number(serverOrder.customer_balance_snapshot_minor ?? serverOrder.customerBalanceSnapshotMinor);
    if (!Number.isSafeInteger(actual) || actual !== expected.expectedCustomerBalanceSnapshotMinor) return false;
  }
  if (expected.expectedNotes !== undefined &&
      String(serverOrder.notes ?? '') !== String(expected.expectedNotes ?? '')) return false;
  return true;
};


export const syncPendingDayOrderCommands = async (
  orderId: string,
  expectedAdminId: string,
): Promise<void> => {
  const session = await authService.getCurrentSession();
  const activeAdminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
  if (!activeAdminId || activeAdminId !== expectedAdminId) {
    throw new Error('تغير الحساب أثناء تجهيز مزامنة الطلب؛ أوقفنا العملية.');
  }

  const [outboxSnapshot, localOrderItems] = await Promise.all([
    localDb.listOutbox(),
    localDb.list<any>('orderItems'),
  ]);
  const commands = outboxSnapshot.filter(item =>
    item.actorAdminId === expectedAdminId &&
    isDayRepairOrderCommand(item) &&
    orderIdForCommand(item, localOrderItems) === orderId &&
    item.status !== 'accepted'
  );
  if (commands.length > 0) {
    await globalSyncBridge.requestManualSync(commands.map(item => item.commandId), 60000, true);
  }
};

export const verifyDayRepairOrders = async (
  orders: DayRepairOrderCheck[],
  expectedAdminId: string,
): Promise<void> => {
  if (orders.length === 0) throw new Error('DAY_REPAIR_EMPTY_VERIFICATION_SET');
  const uniqueOrderIds = new Set(orders.map(order => order.orderId));
  if (uniqueOrderIds.size !== orders.length) throw new Error('DAY_REPAIR_DUPLICATE_ORDER_IDS');

  // Fetch each authoritative collection once for the whole day. Reading the
  // complete orders/items collections once per order multiplied thousands of
  // pages of RPC work for a 73-order repair and made LTE recovery fragile.
  const [serverOrders, serverItems] = await Promise.all([
    readAuthoritativeSyncCollection('orders'),
    readAuthoritativeSyncCollection('order_items'),
  ]);
  const verifiedSession = await authService.getCurrentSession();
  if (String((verifiedSession as any)?.userId ?? (verifiedSession as any)?.id ?? '') !== expectedAdminId) {
    throw new Error('تغير الحساب بعد قراءة نتيجة الخادم؛ لم نعتمد نتيجة التحقق.');
  }

  const [latestOutbox, localOrderItems] = await Promise.all([
    localDb.listOutbox(),
    localDb.list<any>('orderItems'),
  ]);
  const errors: string[] = [];
  const latestCommandsByOrder = new Map<string, OutboxRecord[]>();
  for (const order of orders) {
    const serverOrder = serverOrders.find(row =>
      String(row.id) === order.orderId && !row.deleted_at && !row.deletedAt
    );
    const itemSetMatches = matchesExpectedOrderItems(
      serverItems,
      order.orderId,
      order.expectedItems,
      order.allowEmptyItems === true
    );
    const orderRecordMatches = matchesExpectedDayRepairOrder(serverOrder, order);
    const expectedStatus = String(order.expectedStatus || '').toLowerCase();
    const actualStatus = String(serverOrder?.status || '').toLowerCase();
    const statusMatches = !expectedStatus || actualStatus === expectedStatus;
    const latestCommands = latestOutbox.filter(item =>
      item.actorAdminId === expectedAdminId &&
      isDayRepairOrderCommand(item) &&
      orderIdForCommand(item, localOrderItems) === order.orderId
    );
    latestCommandsByOrder.set(order.orderId, latestCommands);
    const unresolved = latestCommands.filter(item => item.status !== 'accepted');
    const serverOrderDayId = String(serverOrder?.day_id || serverOrder?.dayId || '');

    if (!serverOrder) {
      errors.push('الطلب ' + order.orderId + ': لم يظهر في قاعدة البيانات.');
    } else if (serverOrderDayId !== order.expectedDayId) {
      errors.push('الطلب ' + order.orderId + ': مرتبط بيوم عمل مختلف على الخادم.');
    } else if (!orderRecordMatches) {
      errors.push('الطلب ' + order.orderId + ': رقم الطلب أو العميل أو رصيد العميل المسجل وقت الإنشاء أو الملاحظة لا يطابق البيانات المحلية.');
    } else if (!itemSetMatches) {
      errors.push('الطلب ' + order.orderId + ': معرّفات العناصر أو أسعارها أو بيانات الشاحن لا تطابق البيانات المحلية.');
    } else if (!statusMatches) {
      errors.push('الطلب ' + order.orderId + ': حالة الطلب على الخادم لا تطابق الحالة المحلية المتوقعة.');
    } else if (unresolved.length > 0) {
      errors.push('الطلب ' + order.orderId + ': بقيت أوامر إنشاء غير مقبولة: ' +
        unresolved.map(item => item.commandType + ' (' + item.status + ')').join('، '));
    }
  }
  if (errors.length > 0) {
    throw new Error('DAY_REPAIR_BATCH_VERIFICATION_FAILED: ' + errors.slice(0, 8).join(' | '));
  }

  // Clear only overlays/snapshots for commands whose complete order and item
  // set has now been proven on the server. Do not touch unrelated day state.
  const acceptedCommandIds = Array.from(new Set(
    Array.from(latestCommandsByOrder.values())
      .flat()
      .filter(item => item.status === 'accepted')
      .map(item => item.commandId)
  ));
  if (acceptedCommandIds.length > 0) {
    await localDb.runTransaction(['kvStore', 'mutationSnapshots', 'optimisticOverlays'], 'readwrite', tx => {
      for (const commandId of acceptedCommandIds) {
        localDb.deleteMutationSnapshotWithTx(tx, commandId);
        localDb.removeOverlaysForCommandWithTx(tx, commandId);
      }
    });
  }

  const orderIds = new Set(orders.map(order => order.orderId));
  const expectedItemIds = new Set(orders.flatMap(order => order.expectedItems.map(item => item.id)));
  const acceptedCommandIdSet = new Set(acceptedCommandIds);
  const remainingRelatedOverlays = (await localDb.listOverlays()).filter(overlay => {
    const overlayOrderId = String(
      overlay.entityPayload?.orderId || overlay.entityPayload?.order_id ||
      overlay.patch?.orderId || overlay.patch?.order_id || ''
    );
    return (
      (overlay.entityType === 'orders' && orderIds.has(String(overlay.entityId))) ||
      (['order_items', 'orderItems'].includes(overlay.entityType) &&
        (expectedItemIds.has(String(overlay.entityId)) || orderIds.has(overlayOrderId))) ||
      acceptedCommandIdSet.has(overlay.commandId)
    );
  });
  if (remainingRelatedOverlays.length > 0) {
    throw new Error(
      'VERIFIED_DAY_HAS_REMAINING_OPTIMISTIC_OVERLAYS: تم التحقق من طلبات اليوم على الخادم لكن بقيت إسقاطات محلية مرتبطة بها؛ لم نعلن اكتمال الإصلاح.'
    );
  }
};

export const syncAndVerifyDayOrder = async (
  order: DayRepairOrderCheck,
  expectedAdminId: string,
  options: { syncPendingCommands?: boolean } = {}
): Promise<void> => {
  if (options.syncPendingCommands !== false) {
    await syncPendingDayOrderCommands(order.orderId, expectedAdminId);
  }
  await verifyDayRepairOrders([order], expectedAdminId);
};
