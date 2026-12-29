import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronLeft, ChevronRight, Clock3, Loader2, RefreshCw, ShieldCheck } from 'lucide-react';
import { localDb, OutboxRecord } from '../../infrastructure/localDb/localDb';
import { authService } from '../../services/auth/authService';
import { globalSyncBridge } from '../../infrastructure/sync/syncBridge';
import { getOrdersForDay, reconcileAcceptedBusinessDay } from '../pages/dayOrdersStore';
import { createDayRepairSnapshot, getPayloadDayId, isExplicitlyOpenBusinessDay, isMissingDayCommand, isOrderCreationCommand, readAuthoritativeSyncCollection, resolveRepairDayId, resolveRepairOrderId, findPendingUnsupportedDayOrderCommands, restoreMissingBusinessDayOnServer, syncPendingDayOrderCommands, verifyDayRepairOrders } from '../../infrastructure/sync/dayRepairService';
import { useI18n } from '../../i18n/i18nContext';
import { Button } from '../ui/Button';

type DayOrder = Awaited<ReturnType<typeof getOrdersForDay>>[number];
type RepairOrderState = 'waiting' | 'syncing' | 'synced' | 'failed';
type RepairStepStatus = 'waiting' | 'active' | 'done' | 'failed';
interface RepairProgressStep { id: string; title: string; detail: string; status: RepairStepStatus; }

const currentRepairFailureStage = (message: string): string => {
  if (message.includes('SYNC_IDLE_TIMEOUT')) return 'inspect.wait_for_sync_idle';
  if (message.includes('restore_missing_business_day') || message.includes('ترميم اليوم')) return 'day.restore_on_server';
  if (message.includes('verify') || message.includes('التحقق')) return 'sync.verify';
  return 'repair.active_stage';
};
interface RepairProgress {
  dayId: string;
  date: string;
  steps: RepairProgressStep[];
  currentOrder: number;
  totalOrders: number;
  error?: string;
  completed: boolean;
  serverDayId?: string;
}

interface RepairOrder extends DayOrder {
  commandIds: string[];
  state: RepairOrderState;
  shortStatus: string;
  dependencyHint?: string;
  error?: string;
}
interface RepairDay {
  dayId: string;
  date: string;
  orders: RepairOrder[];
  reason: string;
  serverDayId?: string;
  openedOnServer: boolean;
  expanded: boolean;
  syncing: boolean;
  repaired: boolean;
  incompleteOrderIds: string[];
}

const statusLabel = (status: OutboxRecord['status'], ar: boolean): string => {
  const labels: Record<string, [string, string]> = {
    pending: ['بانتظار الإرسال', 'Waiting to send'],
    READY: ['جاهز للإرسال', 'Ready to send'],
    syncing: ['قيد المزامنة', 'Syncing'],
    blocked: ['محجوز بانتظار أمر سابق', 'Waiting for a dependency'],
    rejected: ['تعذّر الإرسال', 'Send failed'],
    conflict: ['يحتاج مراجعة', 'Needs review'],
    accepted: ['تمت المزامنة', 'Synced'],
    PENDING_RECONCILIATION: ['بانتظار المطابقة', 'Awaiting reconciliation'],
  };
  return labels[String(status)]?.[ar ? 0 : 1] || String(status);
};

interface SyncErrorRepairPageProps {
  onOpenDay: (serverDayId: string, originalDayId: string) => void;
  selectedDayId?: string;
  onSelectDay?: (dayId: string) => void;
}

export const SyncErrorRepairPage: React.FC<SyncErrorRepairPageProps> = ({ onOpenDay, selectedDayId, onSelectDay }) => {
  const { locale } = useI18n();
  const ar = locale === 'ar';
  const [days, setDays] = useState<RepairDay[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyDayId, setBusyDayId] = useState<string | null>(null);
  const [online, setOnline] = useState(typeof navigator === 'undefined' ? true : navigator.onLine);
  const [activeAdminId, setActiveAdminId] = useState('');
  const [repairProgress, setRepairProgress] = useState<RepairProgress | null>(null);

  const updateRepairStep = (stepId: string, status: RepairStepStatus, detail?: string) => {
    setRepairProgress(current => current ? {
      ...current,
      steps: current.steps.map(step => step.id === stepId
        ? { ...step, status, detail: detail ?? step.detail }
        : step),
    } : current);
  };

  const loadDays = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const session = await authService.getCurrentSession();
      const adminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
      if (!adminId) throw new Error('تعذر تحديد الحساب الحالي.');
      setActiveAdminId(adminId);
      const [outbox, history, localDays, metadata, localOrders, localOrderItems] = await Promise.all([
        localDb.listOutbox(),
        localDb.listHistory(),
        localDb.list<any>('businessDays'),
        localDb.list<any>('systemMetadata'),
        localDb.list<any>('orders'),
        localDb.list<any>('orderItems'),
      ]);
      const verifiedSession = await authService.getCurrentSession();
      const verifiedAdminId = String((verifiedSession as any)?.userId ?? (verifiedSession as any)?.id ?? '');
      if (verifiedAdminId !== adminId) throw new Error('تغير الحساب أثناء فحص الأخطاء؛ لم نعرض نتائج الحساب السابق.');
      // Repair discovery is server-authoritative: compare every locally known day with the canonical server collection.
      const serverDays = await readAuthoritativeSyncCollection('business_days');
      const historyByCommand = new Map(history.map(item => [item.commandId, item]));
      const owned = outbox.filter(item => item.actorAdminId === adminId);
      const outboxById = new Map(owned.map(item => [item.commandId, item]));
      const dayGroups = new Map<string, OutboxRecord[]>();
      for (const item of owned) {
        if (!isMissingDayCommand(item, historyByCommand.get(item.commandId), outboxById, localOrders, localOrderItems)) continue;
        // Resolve order-item commands through their local parent order. If no
        // day can be established, keep a visible non-repairable diagnostic row.
        const dayId = resolveRepairDayId(item, localOrders, localOrderItems);
        dayGroups.set(dayId, [...(dayGroups.get(dayId) || []), item]);
      }
      const allRepairMarkers = metadata.filter(item => String(item.key || '').startsWith('day_sync_repair:') && item.adminId === adminId);
      const repairMarkers = allRepairMarkers.filter(item => item.state !== 'COMPLETE');
      for (const marker of repairMarkers) {
        const dayId = String(marker.dayId || '');
        if (!dayId || dayGroups.has(dayId)) continue;
        dayGroups.set(dayId, owned.filter(item => getPayloadDayId(item) === dayId && item.commandType === 'CREATE_ORDER'));
      }
      // Do not rely only on failed Outbox commands: accepted commands and COMPLETE
      // markers can still hide a locally populated day that is absent on the server.
      const ownedOrderIds = new Set(owned.filter(isOrderCreationCommand).map(item => resolveRepairOrderId(item, localOrderItems)).filter(Boolean));
      const markedOrderIds = new Set(allRepairMarkers.flatMap(marker => Array.isArray(marker.orderIds) ? marker.orderIds.map(String) : []));
      for (const localDay of localDays) {
        const localDayId = String(localDay.id || '');
        if (!localDayId) continue;
        const localDate = String(localDay.businessDate || localDay.business_date || localDay.date || (localDayId.startsWith('day-') ? localDayId.slice(4) : ''));
        if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate)) continue;
        const dayOrders = localOrders.filter(order => String(order.dayId || order.day_id || '') === localDayId);
        if (!dayOrders.some(order => ownedOrderIds.has(String(order.id)) || markedOrderIds.has(String(order.id)) || String(order.adminId || order.actorAdminId || '') === adminId)) continue;
        const existsOnServer = serverDays.some(serverDay =>
          String(serverDay.id || '') === localDayId ||
          String(serverDay.business_date || serverDay.businessDate || '') === localDate
        );
        if (existsOnServer) continue;
        if (!dayGroups.has(localDayId)) {
          dayGroups.set(localDayId, owned.filter(item => isOrderCreationCommand(item) &&
            dayOrders.some(order => resolveRepairOrderId(item, localOrderItems) === String(order.id))));
        }
      }

      // Also detect orders whose local business-day parent is missing entirely.
      // This preserves visibility when an accepted Outbox command outlives its day row.
      for (const localOrder of localOrders) {
        const orderId = String(localOrder.id || '');
        const localDayId = String(localOrder.dayId || localOrder.day_id || '');
        if (!orderId || !localDayId || (!ownedOrderIds.has(orderId) && !markedOrderIds.has(orderId) && String(localOrder.adminId || localOrder.actorAdminId || '') !== adminId)) continue;
        if (dayGroups.has(localDayId)) continue;
        const localDay = localDays.find(day => String(day.id || '') === localDayId);
        const relatedCommands = owned.filter(item => isOrderCreationCommand(item) && resolveRepairOrderId(item, localOrderItems) === orderId);
        const relatedMarker = allRepairMarkers.find(marker => String(marker.dayId || '') === localDayId);
        const relatedPayload = (relatedCommands[0]?.payload || {}) as any;
        const candidateDate = String(localDay?.businessDate || localDay?.business_date || localDay?.date || relatedMarker?.date || relatedPayload.businessDate || relatedPayload.business_date || (localDayId.startsWith('day-') ? localDayId.slice(4) : ''));
        const existsOnServer = serverDays.some(serverDay =>
          String(serverDay.id || '') === localDayId ||
          (candidateDate && String(serverDay.business_date || serverDay.businessDate || '') === candidateDate)
        );
        if (!existsOnServer) dayGroups.set(localDayId, relatedCommands);
      }

      const nextDays: RepairDay[] = [];
      for (const [dayId, roots] of dayGroups) {
        const localDay = localDays.find(day => String(day.id) === dayId);
        const creator = owned.find(item => ['OPEN_DAY', 'CREATE_BUSINESS_DAY'].includes(item.commandType) &&
          String(((item.payload || {}) as any).id || item.aggregateId || '') === dayId);
        const creatorPayload = (creator?.payload || {}) as any;
        const rootPayload = (roots[0]?.payload || {}) as any;
        const marker = repairMarkers.find(item => String(item.dayId) === dayId);
        const explicitDate = String(marker?.date || localDay?.businessDate || localDay?.business_date ||
          creatorPayload.businessDate || creatorPayload.business_date ||
          rootPayload.businessDate || rootPayload.business_date || '');
        const dayIdDate = dayId.startsWith('day-') ? dayId.slice(4) : '';
        const date = /^\d{4}-\d{2}-\d{2}$/.test(explicitDate)
          ? explicitDate
          : /^\d{4}-\d{2}-\d{2}$/.test(dayIdDate) ? dayIdDate : '';
        const effectiveDayId = String(marker?.serverDayId || dayId);
        const dayOrders = await getOrdersForDay(effectiveDayId, ar ? 'ar' : 'en');
        const dayOrderCommands = owned.filter(item => {
          if (!isOrderCreationCommand(item)) return false;
          const orderId = resolveRepairOrderId(item, localOrderItems);
          const localOrder = localOrders.find(order => String(order.id) === orderId);
          const commandDayId = getPayloadDayId(item) || String(localOrder?.dayId || localOrder?.day_id || '');
          return commandDayId === effectiveDayId || (commandDayId === dayId && effectiveDayId === dayId);
        });
        const incompleteOrderIds = Array.from(new Set(dayOrderCommands.map(item => resolveRepairOrderId(item, localOrderItems)).filter(id => id && !dayOrders.some(order => order.id === id))));
        const ordered = [...dayOrders].sort((a, b) => (a.orderNumber || 0) - (b.orderNumber || 0));
        const orders: RepairOrder[] = ordered.map(order => {
          const commands = owned.filter(item => resolveRepairOrderId(item, localOrderItems) === order.id && isOrderCreationCommand(item));
          const blockedCommand = commands.find(item => item.status === 'blocked');
          const latestCommand = commands.find(item => item.status !== 'accepted');
          const relevantHistory = [historyByCommand.get(order.id), ...order.items.map(item => historyByCommand.get(item.id))].filter(Boolean) as any[];
          const allHistorySucceeded = relevantHistory.length > 0 && relevantHistory.every(item => ['SUCCESS', 'SUCCEEDED'].includes(String(item.state).toUpperCase()));
          const historyDependency = relevantHistory.find(item => item.dependencyCommandId || item.dependencyCommandIds?.length);
          return {
            ...order,
            commandIds: commands.filter(item => item.status !== 'accepted').map(item => item.commandId),
            state: 'waiting',
            shortStatus: blockedCommand ? statusLabel(blockedCommand.status, ar) : latestCommand ? statusLabel(latestCommand.status, ar) : allHistorySucceeded ? (ar ? 'تمت المزامنة' : 'Synced') : (ar ? 'بانتظار التحقق' : 'Awaiting verification'),
            dependencyHint: blockedCommand?.dependencyCommandId || blockedCommand?.dependencyCommandIds?.[0] || historyDependency?.dependencyCommandId || historyDependency?.dependencyCommandIds?.[0] || undefined,
          };
        });
        const rawRepairReason = String(marker?.lastError || roots.map(item => String(item.lastError || historyByCommand.get(item.commandId)?.errorMessage || '')).find(Boolean) || '');
        const reason = rawRepairReason === 'BUSINESS_DAY_REPAIR_IN_PROGRESS'
          ? (ar ? 'محاولة الصيانة السابقة توقفت قبل اكتمالها؛ الأوامر محجوزة بأمان ويمكن استئناف الإصلاح.' : 'The previous repair stopped before completion; creator commands are safely held and repair can resume.')
          : rawRepairReason || (roots.length === 0
            ? (ar ? 'اليوم موجود محلياً لكنه غير موجود على الخادم، ولم نعثر على أوامر إرسال محلية مرتبطة به.' : 'The day exists locally but is missing on the server, and no related local send commands were found.')
            : dayId.startsWith('unresolved:')
              ? (ar ? 'تعذر تحديد يوم العمل الأصلي لهذا الأمر (' + roots.map(item => item.commandId).join('، ') + '). الفحص كشف المشكلة لكنه لن ينشئ يوماً بتاريخ تخميني.' : 'The original business day could not be resolved for command ' + roots.map(item => item.commandId).join(', ') + '. The issue is visible, but no day will be created from a guessed date.')
              : (ar ? 'الطلب مرتبط بيوم عمل لم يتأكد وجوده على الخادم.' : 'The order references a business day not confirmed on the server.'));
        nextDays.push({
          dayId, date, orders, reason, serverDayId: marker?.serverDayId, openedOnServer: Boolean(marker?.serverDayId), expanded: selectedDayId ? dayId === selectedDayId : false, syncing: false, repaired: marker?.state === 'COMPLETE', incompleteOrderIds,
        });
      }
      nextDays.sort((a, b) => b.date.localeCompare(a.date));
      setDays(nextDays);
    } catch (error: any) {
      console.error('Could not load day sync repair workspace:', error);
      setLoadError(error?.message || (ar ? 'تعذر تحميل بيانات الإصلاح. لم يكتمل الفحص.' : 'Unable to load repair data. The scan did not complete.'));
    } finally {
      setLoading(false);
    }
  }, [ar, selectedDayId]);

  useEffect(() => { void loadDays(); }, [loadDays]);
  useEffect(() => {
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  const repairDay = async (dayId: string) => {
    const day = days.find(item => item.dayId === dayId);
    if (!day || !day.date || !online || busyDayId) return;
    setBusyDayId(dayId);
    const releaseBackgroundSync = globalSyncBridge.suspendBackgroundSync();
    setRepairProgress({
      dayId,
      date: day.date,
      steps: [
        { id: 'inspect', title: ar ? 'فحص بيانات الجهاز وتهيئة الإصلاح' : 'Inspect local records and prepare repair', detail: ar ? 'تهيئة الفحص المحلي وانتظار محرك المزامنة ثم التحقق من الحساب والبيانات.' : 'Preparing local inspection, waiting for the sync engine, then validating account and records.', status: 'active' },
        { id: 'day', title: ar ? 'إنشاء اليوم أو اعتماد اليوم الموجود' : 'Create day or confirm existing day', detail: ar ? 'بانتظار نتيجة Supabase.' : 'Waiting for Supabase confirmation.', status: 'waiting' },
        { id: 'link', title: ar ? 'ربط طلبات هذا اليوم' : 'Link this day’s orders', detail: ar ? 'لم يبدأ الربط بعد.' : 'Linking has not started.', status: 'waiting' },
        { id: 'sync', title: ar ? 'مزامنة الطلبات والتحقق منها' : 'Sync and verify orders', detail: ar ? 'لم تبدأ المزامنة بعد.' : 'Order sync has not started.', status: 'waiting' },
        { id: 'finish', title: ar ? 'اعتماد اكتمال الإصلاح' : 'Confirm repair completion', detail: ar ? 'بانتظار التحقق النهائي.' : 'Waiting for final verification.', status: 'waiting' },
      ],
      currentOrder: 0,
      totalOrders: day.orders.length,
      completed: false,
    });
    let activeOrderId: string | null = null;
    let localRelinkCompleted = false;
    let canonicalDayId = '';
    let repairCommandId = '';
    let repairRequestedDayId = '';
    let repairServerProcessedAt = '';
    let dayCreatedByRepair = false;
    let supersededDayCommandIds: string[] = [];
    const repairMarkerKey = 'day_sync_repair:' + dayId;
    setDays(current => current.map(item => item.dayId === dayId ? { ...item, syncing: true, expanded: true } : item));
    try {
      // Persist the attempt before waiting for the sync lock. A timeout here
      // used to leave no durable repair record because the marker was created
      // only after preflight; that hid the exact point where execution stopped.
      const priorAttemptMarker = await localDb.get<any>('systemMetadata', repairMarkerKey);
      await localDb.set('systemMetadata', repairMarkerKey, {
        ...(priorAttemptMarker && priorAttemptMarker.adminId === activeAdminId ? priorAttemptMarker : {}),
        key: repairMarkerKey,
        dayId,
        date: day.date,
        adminId: activeAdminId,
        state: 'IN_PROGRESS',
        phase: 'WAITING_FOR_SYNC_IDLE',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      // Suspend new background cycles first, then wait for the already-running
      // cycle to release its writer lock. Fifteen seconds was too short for a
      // slow LTE/Supabase round trip and made the first repair step fail before
      // the repair had even inspected the records.
      updateRepairStep('inspect', 'active', ar
        ? 'إيقاف بدء دورات مزامنة جديدة وانتظار الدورة الجارية بأمان (حتى 60 ثانية)، ثم إعادة قراءة بيانات اليوم والطلبات.'
        : 'Preventing new background cycles and safely waiting for the active cycle (up to 60 seconds), then re-reading this day and its orders.');
      await globalSyncBridge.waitForIdle(60000);

      const latestSession = await authService.getCurrentSession();
      const adminId = String((latestSession as any)?.userId ?? (latestSession as any)?.id ?? '');
      if (!adminId || adminId !== activeAdminId) throw new Error('تم تغيير الحساب؛ أوقفنا الإصلاح لحماية البيانات.');

      const effectiveDayId = String(day.serverDayId || day.dayId);
      const [latestLocalDays, latestOutbox, latestHistory] = await Promise.all([
        localDb.list<any>('businessDays'),
        localDb.listOutbox(),
        localDb.listHistory(),
      ]);
      const currentLocalDay = latestLocalDays.find(item => String(item.id || '') === day.dayId);
      const currentLocalDate = String(currentLocalDay?.businessDate || currentLocalDay?.business_date || currentLocalDay?.date || '');
      if (currentLocalDay && currentLocalDate && currentLocalDate !== day.date) {
        throw new Error('LOCAL_BUSINESS_DAY_DATE_CHANGED: تاريخ اليوم المحلي لم يعد يطابق تاريخ الإصلاح؛ لم نغيّر أي بيانات.');
      }
      const latestOwnedCommands = latestOutbox.filter(item => item.actorAdminId === adminId);
      const latestHistoryByCommand = new Map(latestHistory.map(item => [item.commandId, item]));
      const freshOrders = await getOrdersForDay(effectiveDayId, ar ? 'ar' : 'en');
      // Keep the canonical local order entities alongside the UI projection:
      // UIDayOrderDetail.customerId is a display code, not the database UUID.
      const canonicalLocalOrders = await localDb.list<any>('orders');
      const canonicalOrdersById = new Map(canonicalLocalOrders.map(order => [String(order.id), order]));
      if (freshOrders.length === 0) {
        throw new Error('NO_LOCAL_ORDERS_TO_REPAIR: لم نعثر على طلبات محلية حالية لهذا اليوم؛ لم نُنشئ يوماً ولم نرسل أي أمر.');
      }
      const freshOrderIds = freshOrders.map(order => String(order.id || ''));
      if (freshOrderIds.some(id => !id) || new Set(freshOrderIds).size !== freshOrderIds.length) {
        throw new Error('LOCAL_ORDER_ID_INTEGRITY_ERROR: توجد معرّفات طلبات فارغة أو مكررة؛ أوقفنا الإصلاح.');
      }
      const freshItemIds = freshOrders.flatMap(order => order.items.map(item => String(item.id || '')));
      if (freshItemIds.some(id => !id) || new Set(freshItemIds).size !== freshItemIds.length) {
        throw new Error('LOCAL_ORDER_ITEM_ID_INTEGRITY_ERROR: توجد معرّفات عناصر فارغة أو مكررة؛ أوقفنا الإصلاح.');
      }
      for (const order of freshOrders) {
        if (String(order.status || '').toLowerCase() !== 'cancelled' && order.items.length === 0) {
          throw new Error('LOCAL_ORDER_HAS_NO_ITEMS: الطلب #' + String(order.orderNumber || order.id) + ' لا يحتوي عناصر محلية قابلة للتحقق.');
        }
        for (const item of order.items) {
          const amount = Number(item.priceMinor);
          if (!Number.isSafeInteger(amount) || amount < 0) {
            throw new Error('LOCAL_ORDER_ITEM_AMOUNT_INVALID: عنصر الطلب ' + item.id + ' يحتوي مبلغاً غير صالح؛ لم نرسل أي شيء.');
          }
        }
      }
      // Use the fresh local snapshot after the sync lock is released. A harmless
      // background reconciliation may have changed display projections since
      // the page loaded; rejecting every such change made repair unusable.
      // Actual order/item IDs, values and server relationships are verified
      // again before any order is accepted as repaired.
      const previousSnapshot = createDayRepairSnapshot(day.orders);
      const currentSnapshot = createDayRepairSnapshot(freshOrders);
      const snapshotChanged = JSON.stringify(currentSnapshot) !== JSON.stringify(previousSnapshot);
      setRepairProgress(current => current ? { ...current, totalOrders: freshOrders.length, currentOrder: 0 } : current);
      const activeDayCommands = latestOwnedCommands.filter(item =>
        ['OPEN_DAY', 'CREATE_BUSINESS_DAY'].includes(item.commandType) &&
        String(((item.payload || {}) as any).id || item.aggregateId || '') === day.dayId
      );
      const unresolvedDayCommands = activeDayCommands.filter(item => item.status !== 'accepted');
      if (unresolvedDayCommands.some(item => item.status === 'conflict' || latestHistoryByCommand.get(item.commandId)?.state === 'CONFLICT')) {
        throw new Error('BUSINESS_DAY_CREATOR_CONFLICT: أمر إنشاء اليوم لديه تعارض مسجل؛ لن نتجاوز التعارض أو ننشئ يوماً بديلاً.');
      }
      updateRepairStep('inspect', 'done', snapshotChanged
        ? (ar
          ? 'اكتمل الفحص بعد انتظار محرك المزامنة. تغيّرت لقطة العرض منذ فتح الصفحة؛ اعتمدنا أحدث بيانات محلية سليمة (' + freshOrders.length + ' طلب) وسنتحقق من كل طلب وعنصر على الخادم قبل اعتماد الإصلاح.'
          : 'Inspection completed after the sync engine became idle. The display snapshot changed since the page opened; using the latest valid local data (' + freshOrders.length + ' orders) and verifying every order/item on the server before completion.')
        : (ar
          ? 'اكتمل الفحص المحلي بعد انتظار المحرك. تم التحقق من الحساب ومعرّفات الطلبات والعناصر وسلامة المبالغ.'
          : 'Local preflight completed after the sync engine became idle. Account, order/item IDs and amounts passed integrity checks.'));

      // Persist the repair command ID before the remote mutation. If the RPC
      // commits but its response times out, the next click replays this exact
      // command and payload instead of creating a second logical repair.
      const previousRepairMarker = await localDb.get<any>('systemMetadata', repairMarkerKey);
      const reusableRepairCommandId = previousRepairMarker?.adminId === adminId && previousRepairMarker?.date === day.date
        ? String(previousRepairMarker?.repairCommandId || '')
        : '';
      repairCommandId = reusableRepairCommandId || crypto.randomUUID();
      const reusableRequestedDayId = previousRepairMarker?.adminId === adminId && previousRepairMarker?.date === day.date
        ? String(previousRepairMarker?.repairRequestedDayId || '')
        : '';
      const originalDayIdIsUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(dayId);
      repairRequestedDayId = originalDayIdIsUuid ? dayId : (reusableRequestedDayId || crypto.randomUUID());
      await localDb.set('systemMetadata', repairMarkerKey, {
        key: repairMarkerKey,
        dayId,
        date: day.date,
        adminId,
        repairCommandId,
        repairRequestedDayId,
        orderIds: day.orders.map(order => order.id),
        orderSnapshot: createDayRepairSnapshot(day.orders),
        state: 'IN_PROGRESS',
        updatedAt: new Date().toISOString(),
      });

      // The server transaction itself decides whether this date is absent,
      // already open under another UUID, or closed. No stale client read is
      // allowed to decide whether to create/reopen the parent day.
      updateRepairStep('day', 'active', ar ? 'جارٍ سؤال Supabase: هل اليوم موجود ومفتوح أم يحتاج إنشاء؟' : 'Checking Supabase to determine whether the day exists and is open.');
      const restored = await restoreMissingBusinessDayOnServer(day.date, dayId, adminId, {
        commandId: repairCommandId,
        proposedDayId: repairRequestedDayId,
      });
      canonicalDayId = restored.dayId;
      repairCommandId = restored.commandId;
      repairServerProcessedAt = restored.serverProcessedAt;
      dayCreatedByRepair = restored.created;
      supersededDayCommandIds = restored.supersededCommandIds;
      updateRepairStep('day', 'done', restored.created
        ? (ar ? 'تم إنشاء اليوم على Supabase وتأكيد أنه مفتوح.' : 'The day was created on Supabase and verified open.')
        : (ar ? 'اليوم موجود ومفتوح؛ تم اعتماد معرّفه الصحيح دون إعادة فتحه.' : 'The existing open day was confirmed without reopening it.'));
      updateRepairStep('link', 'active', ar
        ? 'جارٍ ربط اليوم والطلبات المحلية بمعرّف اليوم المعتمد على الخادم.'
        : 'Linking the local day and its orders to the server-confirmed canonical ID.');
      await reconcileAcceptedBusinessDay({
        commandId: restored.commandId,
        commandType: 'OPEN_DAY',
        aggregateType: 'business_days',
        aggregateId: dayId,
        payload: { id: dayId, businessDate: day.date },
        status: 'accepted',
        retryCount: 0,
        createdAt: new Date().toISOString(),
        deviceId: '',
        actorAdminId: adminId,
      } as OutboxRecord, {
        success: true,
        result: { businessDayId: canonicalDayId, businessDay: restored.businessDay },
        rpcReached: true,
      });
      localRelinkCompleted = true;

      // Persist the canonical server ID immediately after local relinking so
      // a later failure can reload the same local orders and resume safely.
      await localDb.set('systemMetadata', repairMarkerKey, {
        key: repairMarkerKey,
        dayId,
        date: day.date,
        serverDayId: canonicalDayId,
        adminId,
        repairCommandId,
        repairRequestedDayId,
        repairServerProcessedAt,
        dayCreatedByRepair,
        supersededDayCommandIds,
        orderIds: freshOrders.map(order => order.id),
        orderSnapshot: createDayRepairSnapshot(freshOrders),
        state: 'IN_PROGRESS',
        updatedAt: new Date().toISOString(),
      });

      // Re-read after the transactional RPC; exactly one open row with the
      // returned canonical ID is required before any order command is sent.
      const afterDays = await readAuthoritativeSyncCollection('business_days');
      const createdMatches = afterDays.filter(row => String(row.business_date || row.businessDate || '') === day.date);
      if (createdMatches.length !== 1 || String(createdMatches[0]?.id || '') !== canonicalDayId) {
        throw new Error(createdMatches.length > 1
          ? 'ظهر أكثر من يوم بنفس التاريخ بعد محاولة الإصلاح؛ أوقفنا الربط لمنع التكرار.'
          : 'لم يثبت الفحص اللاحق أن اليوم الذي أعاده مسار الترميم هو السجل الوحيد على الخادم. لم نرسل الطلبات.');
      }
      if (!isExplicitlyOpenBusinessDay(createdMatches[0])) {
        throw new Error('اليوم موجود على الخادم لكنه مغلق؛ لن نعيد فتحه ولن نرسل الطلبات.');
      }
      if (!canonicalDayId) throw new Error('لم نحصل على معرّف يوم موثوق من الخادم؛ أوقفنا مزامنة الطلبات.');
      const canonicalOrders = await getOrdersForDay(canonicalDayId, ar ? 'ar' : 'en');
      const originalOrderIds = new Set(freshOrders.map(order => order.id));
      const ordered = canonicalOrders.filter(order => originalOrderIds.has(order.id)).sort((a, b) => (a.orderNumber || 0) - (b.orderNumber || 0));
      if (ordered.length !== freshOrders.length) {
        throw new Error('بعد تثبيت اليوم على الخادم لم نستطع استرجاع جميع الطلبات المحلية تحت معرّف اليوم المعتمد. لم نرسل أي طلب.');
      }
      updateRepairStep('link', 'done', ar
        ? 'تم اعتماد معرّف اليوم وربط جميع الطلبات المحلية المحددة به؛ العدد ' + ordered.length + '.'
        : 'All ' + ordered.length + ' selected local orders are linked to the canonical day.');

      const unsupportedMutations = await findPendingUnsupportedDayOrderCommands(
        ordered.map(order => order.id),
        adminId
      );
      if (unsupportedMutations.length > 0) {
        const details = unsupportedMutations
          .map(item => item.commandType + ' [' + item.status + ']')
          .join('، ');
        throw new Error(ar
          ? 'وجدنا أوامر تعديل أو إلغاء أو تسليم معلّقة داخل طلبات هذا اليوم (' + details + '). لم نعتبر اليوم مكتملاً؛ هذه الأوامر قد تحتاج BIN أو لها أثر مالي، ولن نرسلها ضمن إصلاح إنشاء الطلبات.'
          : 'Pending order mutations were found (' + details + '). The day will not be marked complete; these commands may require BIN or have financial side effects and are not sent by the structural day-repair worker.');
      }

      // Send each order's dependency chain in its original order. Do not
      // re-read the entire server orders/items collections per order: the
      // authoritative collections are fetched once after all selected sends.
      const verificationOrders = ordered.map(order => {
        const isCancelledOrder = String(order.status || '').toLowerCase() === 'cancelled';
        if (!order.items.length && !isCancelledOrder) {
          throw new Error('الطلب ' + order.orderNumber + ' لا يحتوي عناصر محلية قابلة للتحقق؛ أوقفنا الإصلاح.');
        }
        const canonicalOrder = canonicalOrdersById.get(String(order.id));
        if (!canonicalOrder) {
          throw new Error('LOCAL_CANONICAL_ORDER_MISSING: تعذر العثور على سجل الطلب الأصلي #' + String(order.orderNumber || order.id) + '؛ أوقفنا الإصلاح قبل إرسال الطلبات.');
        }
        const expectedCustomerId = String(canonicalOrder.customerId || canonicalOrder.customer_id || '');
        const expectedDisplayNumber = Number(canonicalOrder.displayNumber ?? canonicalOrder.display_number);
        const expectedCustomerBalanceSnapshotMinor = Number(
          canonicalOrder.customerBalanceSnapshotMinor ?? canonicalOrder.customer_balance_snapshot_minor ?? 0
        );
        const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (!uuidPattern.test(expectedCustomerId) ||
            !Number.isSafeInteger(expectedDisplayNumber) || expectedDisplayNumber < 1 ||
            !Number.isSafeInteger(expectedCustomerBalanceSnapshotMinor)) {
          throw new Error('LOCAL_CANONICAL_ORDER_METADATA_INVALID: رقم الطلب أو معرّف العميل أو رصيد العميل غير صالح في السجل المحلي؛ لم نرسل أي طلب.');
        }
        return {
          orderId: order.id,
          expectedDayId: canonicalDayId,
          expectedCustomerId,
          expectedDisplayNumber,
          expectedCustomerBalanceSnapshotMinor,
          expectedNotes: String(canonicalOrder.notes ?? canonicalOrder.note ?? ''),
          expectedItems: order.items.map(item => ({
            id: item.id,
            deviceTypeId: item.deviceTypeId,
            totalPriceMinor: Number(item.priceMinor),
            hasCharger: item.hasCharger === true,
          })),
          expectedStatus: isCancelledOrder ? 'cancelled' : undefined,
          allowEmptyItems: isCancelledOrder,
        };
      });
      updateRepairStep('sync', 'active', ar
        ? 'جارٍ إرسال الطلبات بالتسلسل الصحيح. بعد الإرسال سنقرأ الطلبات والعناصر من الخادم مرة واحدة للتحقق من المجموعة كاملة.'
        : 'Sending orders in dependency order. After sending, the complete server order/item collections will be read once to verify the whole set.');
      let sentOrderCount = 0;
      let verifiedOrderCount = 0;
      for (const order of ordered) {
        activeOrderId = order.id;
        setRepairProgress(current => current ? {
          ...current,
          currentOrder: sentOrderCount,
          steps: current.steps.map(step => step.id === 'sync'
            ? { ...step, detail: (ar ? 'جارٍ إرسال سلسلة الطلب ' : 'Sending order dependency chain ') + (sentOrderCount + 1) + ' / ' + ordered.length + ' · #' + (order.orderNumber || sentOrderCount + 1) }
            : step),
        } : current);
        setDays(current => current.map(item => item.dayId === dayId ? {
          ...item,
          orders: item.orders.map(candidate => candidate.id === order.id
            ? { ...candidate, state: 'syncing', shortStatus: ar ? 'جارٍ إرسال سلسلة الطلب' : 'Sending order dependency chain', error: undefined }
            : candidate),
        } : item));
        await syncPendingDayOrderCommands(order.id, adminId);
        activeOrderId = null;
        sentOrderCount += 1;
        setRepairProgress(current => current ? { ...current, currentOrder: sentOrderCount } : current);
      }

      updateRepairStep('sync', 'active', ar
        ? 'اكتمل إرسال ' + sentOrderCount + ' طلباً. جارٍ الآن التحقق من جميع الطلبات والعناصر على الخادم في قراءة موحدة.'
        : 'Sent ' + sentOrderCount + ' orders. Now verifying every order and item against one authoritative server snapshot.');
      await verifyDayRepairOrders(verificationOrders, adminId);
      verifiedOrderCount = ordered.length;
      const verifiedOrderIds = new Set(ordered.map(order => order.id));
      setDays(current => current.map(item => item.dayId === dayId ? {
        ...item,
        orders: item.orders.map(candidate => verifiedOrderIds.has(candidate.id) ? ({
          ...candidate,
          state: 'synced',
          shortStatus: ar ? 'تم التحقق من الطلب وعناصره على الخادم' : 'Order and items verified on server',
          error: undefined,
        }) : candidate),
      } : item));
      setRepairProgress(current => current ? { ...current, currentOrder: verifiedOrderCount } : current);
      updateRepairStep('sync', 'done', ar
        ? 'تم التحقق من جميع الطلبات والعناصر على الخادم: ' + verifiedOrderCount + ' من ' + ordered.length + '.'
        : 'All server orders and items verified: ' + verifiedOrderCount + ' of ' + ordered.length + '.');

      updateRepairStep('finish', 'active', ar ? 'جارٍ تثبيت نتيجة الإصلاح والتحقق من الحساب النهائي.' : 'Persisting the repair result and verifying the active account.');
      const verifiedSessionAfterSync = await authService.getCurrentSession();
      if (String((verifiedSessionAfterSync as any)?.userId ?? (verifiedSessionAfterSync as any)?.id ?? '') !== adminId) {
        throw new Error('تغير الحساب بعد المزامنة؛ لم نعتمد نتيجة الإصلاح.');
      }
      await localDb.set('systemMetadata', 'day_sync_repair:' + dayId, {
        key: 'day_sync_repair:' + dayId, dayId, date: day.date, serverDayId: canonicalDayId,
        adminId, repairCommandId, repairRequestedDayId, repairServerProcessedAt, dayCreatedByRepair, supersededDayCommandIds,
        orderIds: ordered.map(order => order.id), orderSnapshot: createDayRepairSnapshot(ordered),
        state: 'COMPLETE', updatedAt: new Date().toISOString(),
      });
      updateRepairStep('finish', 'done', ar ? 'تم التحقق من اليوم والطلبات والعناصر وحفظ حالة COMPLETE.' : 'The day, orders, and items are verified; COMPLETE was persisted.');
      setRepairProgress(current => current ? { ...current, completed: true, serverDayId: canonicalDayId } : current);
    } catch (error: any) {
      const message = error?.message || 'تعذر إكمال إصلاح اليوم.';
      const syncDiagnostics = globalSyncBridge.getDiagnostics();
      const diagnosticDetail = ' | SYNC_DIAGNOSTICS=' + JSON.stringify(syncDiagnostics);
      const detailedMessage = message + diagnosticDetail;
      setRepairProgress(current => current ? {
        ...current,
        error: detailedMessage,
        steps: current.steps.map(step => step.status === 'active'
          ? { ...step, status: 'failed', detail: ar ? 'توقفت هذه المرحلة: ' + detailedMessage : 'This step stopped: ' + detailedMessage }
          : step),
      } : current);
      try {
        const repairMarkerKey = 'day_sync_repair:' + dayId;
        const existingMarker = await localDb.get<any>('systemMetadata', repairMarkerKey);
        if (existingMarker && existingMarker.adminId === activeAdminId) {
          await localDb.set('systemMetadata', repairMarkerKey, {
            ...existingMarker,
            serverDayId: localRelinkCompleted ? canonicalDayId : existingMarker.serverDayId,
            repairCommandId: repairCommandId || existingMarker.repairCommandId,
            repairRequestedDayId: repairRequestedDayId || existingMarker.repairRequestedDayId,
            repairServerProcessedAt: repairServerProcessedAt || existingMarker.repairServerProcessedAt,
            dayCreatedByRepair,
            supersededDayCommandIds: supersededDayCommandIds.length ? supersededDayCommandIds : existingMarker.supersededDayCommandIds,
            state: 'FAILED',
            lastError: detailedMessage,
            failureStage: currentRepairFailureStage(message),
            failureDiagnostics: syncDiagnostics,
            failureRecordedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        }
      } catch (markerError) {
        console.warn('Could not persist failed repair marker:', markerError);
      }
      setDays(current => current.map(item => item.dayId === dayId ? {
        ...item,
        reason: message,
        orders: item.orders.map(candidate =>
          candidate.id === activeOrderId || candidate.state === 'syncing'
            ? { ...candidate, state: 'failed', shortStatus: ar ? 'فشل الإصلاح' : 'Repair failed', error: detailedMessage }
            : candidate
        ),
      } : item));
    } finally {
      releaseBackgroundSync();
      setDays(current => current.map(item => item.dayId === dayId ? { ...item, syncing: false } : item));
      setBusyDayId(null);
      void loadDays();
    }
  };

  const dayCount = useMemo(() => days.length, [days]);
  const orderCount = useMemo(() => days.reduce((sum, day) => sum + day.orders.length, 0), [days]);

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4" dir={ar ? 'rtl' : 'ltr'}>
      {repairProgress && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/55 p-4" role="dialog" aria-modal="true" aria-labelledby="repair-progress-title" dir={ar ? 'rtl' : 'ltr'}>
          <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-2xl dark:border-[#285247] dark:bg-[#092b25]">
            <div className="border-b border-gray-100 px-5 py-4 dark:border-[#285247]">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                  {repairProgress.completed ? <ShieldCheck className="h-5 w-5" /> : repairProgress.error ? <AlertTriangle className="h-5 w-5" /> : <Loader2 className="h-5 w-5 animate-spin" />}
                </div>
                <div className="min-w-0 flex-1">
                  <h3 id="repair-progress-title" className="font-bold text-gray-900 dark:text-[#daf1de]">{repairProgress.completed ? (ar ? 'اكتمل إصلاح اليوم' : 'Day repair completed') : repairProgress.error ? (ar ? 'توقفت عملية الإصلاح' : 'Repair stopped') : (ar ? 'عمليات إصلاح اليوم' : 'Day repair in progress')}</h3>
                  <p className="mt-0.5 text-xs text-gray-500 dark:text-[#a8c5b5]">{repairProgress.date ? new Date(repairProgress.date + 'T12:00:00').toLocaleDateString(ar ? 'ar' : 'en', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : repairProgress.date}</p>
                </div>
              </div>
            </div>
            <div className="space-y-0 px-5 py-3">
              {repairProgress.steps.map((step, index) => (
                <div key={step.id} className="flex gap-3 py-3">
                  <div className="flex w-7 shrink-0 flex-col items-center">
                    <div className={'flex h-7 w-7 items-center justify-center rounded-full ' + (step.status === 'done' ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/60 dark:text-emerald-300' : step.status === 'failed' ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300' : step.status === 'active' ? 'bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300' : 'bg-gray-100 text-gray-500 dark:bg-[#153d34] dark:text-[#8eaa9e]')}>
                      {step.status === 'done' ? <CheckCircle2 className="h-4 w-4" /> : step.status === 'failed' ? <AlertTriangle className="h-4 w-4" /> : step.status === 'active' ? <Loader2 className="h-4 w-4 animate-spin" /> : <span className="text-xs font-semibold">{index + 1}</span>}
                    </div>
                    {index < repairProgress.steps.length - 1 && <div className="mt-1 min-h-5 w-px flex-1 bg-gray-200 dark:bg-[#285247]" />}
                  </div>
                  <div className="min-w-0 flex-1 pb-1">
                    <p className={'text-sm font-semibold ' + (step.status === 'failed' ? 'text-rose-700 dark:text-rose-300' : step.status === 'done' ? 'text-emerald-700 dark:text-emerald-300' : 'text-gray-900 dark:text-[#daf1de]')}>{step.title}</p>
                    <p className="mt-1 text-xs leading-5 text-gray-500 dark:text-[#a8c5b5]">{step.detail}</p>
                    {step.id === 'sync' && repairProgress.totalOrders > 0 && <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-gray-100 dark:bg-[#153d34]"><div className="h-full rounded-full bg-emerald-500 transition-all" style={{ width: Math.round((repairProgress.currentOrder / repairProgress.totalOrders) * 100) + '%' }} /></div>}
                  </div>
                </div>
              ))}
              {repairProgress.error && <div role="alert" className="mt-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs leading-5 text-rose-800 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-200">{repairProgress.error}</div>}
              {repairProgress.completed && <p className="mt-2 rounded-xl bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200">{ar ? 'تم اعتماد اليوم بنجاح. اضغط تم للانتقال إلى اليوم بعد إغلاق نافذة الإصلاح.' : 'The day is repaired. Select Done to open the day after closing this panel.'}</p>}
            </div>
            {(repairProgress.completed || repairProgress.error) && (
              <div className="border-t border-gray-100 px-5 py-3 dark:border-[#285247]">
                <Button type="button" className="w-full" onClick={() => {
                  const completed = repairProgress.completed;
                  const serverDayId = repairProgress.serverDayId;
                  const originalDayId = repairProgress.dayId;
                  setRepairProgress(null);
                  if (completed && serverDayId) onOpenDay(serverDayId, originalDayId);
                }}>{ar ? (repairProgress.completed ? 'تم' : 'إغلاق') : (repairProgress.completed ? 'Done' : 'Close')}</Button>
              </div>
            )}
          </div>
        </div>
      )}
      <header className="space-y-1 pb-1">
        <h2 className="text-lg font-semibold text-gray-900 dark:text-[#daf1de]">{ar ? 'صيانة أخطاء المزامنة' : 'Sync error maintenance'}</h2>
        <p className="text-sm text-gray-500 dark:text-[#a8c5b5]">{ar ? 'اختر اليوم المتأثر، ثم افتحه على الخادم قبل مزامنة طلباته بالتسلسل.' : 'Choose an affected day, confirm it on the server, then sync its orders in sequence.'}</p>
      </header>

      <div className="flex items-center justify-between gap-3 text-xs text-gray-500 dark:text-[#a8c5b5]">
        <span>{ar ? dayCount + ' أيام · ' + orderCount + ' طلبات تحتاج معالجة' : dayCount + ' days · ' + orderCount + ' orders to process'}</span>
        <button type="button" onClick={() => void loadDays()} disabled={loading || Boolean(busyDayId)} className="inline-flex items-center gap-1.5 hover:text-emerald-700 disabled:opacity-50">
          <RefreshCw className={'h-3.5 w-3.5 ' + (loading ? 'animate-spin' : '')} />
          {ar ? 'تحديث القائمة' : 'Refresh'}
        </button>
      </div>

      {loading ? (
        <div className="py-16 text-center text-sm text-gray-500"><Loader2 className="mx-auto mb-2 h-6 w-6 animate-spin" />{ar ? 'جارٍ قراءة الأيام المتأثرة…' : 'Loading affected days…'}</div>
      ) : loadError ? (
        <div role="alert" className="border-y border-rose-300 dark:border-rose-900 py-8 text-center space-y-3">
          <AlertTriangle className="mx-auto h-7 w-7 text-rose-600" />
          <p className="font-semibold text-rose-800 dark:text-rose-300">{ar ? 'تعذر إكمال فحص الإصلاح' : 'Repair scan could not be completed'}</p>
          <p className="text-sm text-gray-600 dark:text-gray-300">{loadError}</p>
          <Button variant="outline" size="sm" onClick={() => void loadDays()}>{ar ? 'إعادة المحاولة' : 'Try again'}</Button>
        </div>
      ) : days.length === 0 ? (
        <div className="border-y border-emerald-200 dark:border-emerald-900 py-8 text-center">
          <CheckCircle2 className="mx-auto mb-2 h-7 w-7 text-emerald-600" />
          <p className="font-semibold text-gray-800 dark:text-[#daf1de]">{ar ? 'لا توجد أيام تحتاج إصلاحاً حالياً' : 'No days currently need repair'}</p>
        </div>
      ) : (
        <div className="space-y-0">
          {days.filter(day => !selectedDayId || day.dayId === selectedDayId).map(day => (
            <section key={day.dayId} className="overflow-hidden border-b border-gray-200/70 dark:border-[#24483f]/65">
              <button type="button" onClick={() => { if (!selectedDayId) onSelectDay?.(day.dayId); }} aria-expanded={selectedDayId ? true : undefined} disabled={Boolean(selectedDayId)} className="flex w-full items-center justify-between gap-3 py-3.5 text-start hover:bg-gray-100/40 disabled:cursor-default disabled:hover:bg-transparent dark:hover:bg-[#0c312b]/35 dark:disabled:hover:bg-transparent transition-colors">
                <span className="min-w-0">
                  <span className="block text-base font-bold text-gray-900 dark:text-[#daf1de]">{day.date ? new Date(day.date + 'T12:00:00').toLocaleDateString(ar ? 'ar' : 'en', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : (ar ? 'تاريخ اليوم غير محدد' : 'Business date unavailable')}</span>
                  <span className="mt-1 block text-xs text-gray-500 dark:text-[#a8c5b5]">{day.orders.length} {ar ? 'طلبات' : 'orders'}</span>
                </span>
                {day.repaired
                  ? <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400"><CheckCircle2 className="h-4 w-4" />{ar ? 'سبق تأكيد فتح اليوم' : 'Previously confirmed'}</span>
                  : <span className="inline-flex items-center gap-1 text-xs font-semibold text-rose-700 dark:text-rose-400"><AlertTriangle className="h-4 w-4" />{ar ? 'يحتاج إصلاحاً' : 'Needs repair'}</span>}
                {!selectedDayId && (ar ? <ChevronLeft className="h-4 w-4 shrink-0" /> : <ChevronRight className="h-4 w-4 shrink-0" />)}
              </button>
              {(day.expanded || selectedDayId === day.dayId) && (
                <div className="space-y-3 pb-4">
                  <div className="border-t border-gray-200/70 dark:border-[#24483f]/70 px-1 py-3">
                    <p className="text-xs font-semibold text-gray-700 dark:text-[#c4ddce]">{ar ? 'سبب تعطل مزامنة هذا اليوم' : 'Why this day is not syncing'}</p>
                    <p className="mt-1 text-sm text-gray-700 dark:text-gray-200">{/MISSING_BUSINESS_DAY|business day not found|orders_day_id_fkey/i.test(day.reason)
                      ? (ar ? 'الطلبات تشير إلى يوم عمل غير موجود أو غير مؤكد على الخادم.' : 'The orders reference a business day that is missing or not confirmed on the server.')
                      : day.reason}</p>
                    {!day.date && <p className="mt-2 text-xs font-semibold text-amber-700 dark:text-amber-300">{ar ? 'تاريخ اليوم الأصلي غير موجود في البيانات المحلية. أوقفنا الإنشاء حتى لا ننشئ اليوم بتاريخ خاطئ.' : 'The original business date is missing locally. Creation is disabled to avoid opening the wrong date.'}</p>}
                    {day.openedOnServer && <p className="mt-2 text-xs font-semibold text-emerald-700 dark:text-emerald-400">{ar ? 'سبق تأكيد وجود اليوم على الخادم. سيعاد التحقق منه قبل إرسال أي طلب.' : 'The day was previously confirmed on the server. It will be re-verified before any order is sent.'}</p>}
                    {day.incompleteOrderIds.length > 0 && <p className="mt-2 text-xs font-semibold text-rose-700 dark:text-rose-300">{ar ? 'هناك ' + day.incompleteOrderIds.length + ' طلبات مسجلة في Outbox ولا تظهر في بيانات اليوم المحلية. أوقفنا الإصلاح حتى لا نترك طلبات خارج التسلسل.' : day.incompleteOrderIds.length + ' orders exist in the Outbox but are missing from the local day list. Repair is paused to avoid skipping them.'}</p>}
                  </div>
                  <div className="divide-y divide-gray-100/80 dark:divide-[#24483f]/55">
                    {day.orders.map((order, index) => (
                      <div key={order.id} className={'flex items-center justify-between gap-3 py-3 ' + (order.state === 'synced' ? 'px-1' : '')}>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-bold text-gray-500 tabular-nums">#{order.orderNumber || index + 1}</span>
                            <span className="truncate text-sm font-semibold text-gray-900 dark:text-[#daf1de]">{order.customerName}</span>
                          </div>
                          <p className="mt-1 text-[11px] text-gray-500 dark:text-[#a8c5b5]">{ar ? 'يحتوي على ' + order.items.length + ' أجهزة' : order.items.length + ' devices'} · {order.state === 'synced' ? (ar ? 'تمت المزامنة' : 'Synced') : order.shortStatus}</p>
                          {order.dependencyHint && order.state !== 'synced' && <p className="mt-1 text-[10px] text-amber-700 dark:text-amber-300">{ar ? 'يعتمد على أمر سابق' : 'Depends on a prior command'} · <span dir="ltr">{order.dependencyHint.slice(0, 8)}</span></p>}
                          {order.state === 'failed' && order.error && <p className="mt-1 text-xs text-rose-600">{order.error}</p>}
                        </div>
                        <div className="shrink-0 text-[11px] text-gray-500 dark:text-[#a8c5b5]">
                          {order.state === 'synced'
                            ? <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-400"><CheckCircle2 className="h-4 w-4" />{ar ? 'تمت المزامنة' : 'Synced'}</span>
                            : order.state === 'syncing'
                              ? <span className="inline-flex items-center gap-1"><Loader2 className="h-3.5 w-3.5 animate-spin" />{ar ? 'جارٍ الإرسال' : 'Sending'}</span>
                              : <span className="inline-flex items-center gap-1"><Clock3 className="h-3.5 w-3.5" />{ar ? 'بانتظار الدور' : 'Waiting'}</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                  {day.openedOnServer && <div className="flex items-center gap-2 text-xs font-medium text-emerald-700 dark:text-emerald-400"><ShieldCheck className="h-4 w-4" />{ar ? 'اليوم موجود على الخادم؛ سيعاد التحقق منه قبل مزامنة الطلبات.' : 'The day exists on the server and will be re-verified before order sync.'}</div>}
                  <Button type="button" onClick={() => void repairDay(day.dayId)} disabled={!day.date || day.incompleteOrderIds.length > 0 || !online || Boolean(busyDayId)} className="w-full">
                    {busyDayId === day.dayId ? <><Loader2 className="h-4 w-4 animate-spin" />{ar ? 'جارٍ فحص اليوم ومزامنة الطلبات والتحقق منها…' : 'Checking day, syncing orders and verifying…'}</> : ar ? (day.openedOnServer ? 'استكمال إصلاح ومزامنة اليوم' : 'إصلاح ومزامنة اليوم') : (day.openedOnServer ? 'Continue day repair and sync' : 'Repair and sync day')}
                  </Button>
                </div>
              )}
            </section>
          ))}
        </div>
      )}
      {!online && <p className="text-xs text-amber-700 dark:text-amber-300">{ar ? 'يلزم الاتصال بالإنترنت لإصلاح اليوم ومزامنة الطلبات.' : 'Connect to the internet to repair and sync a day.'}</p>}
    </div>
  );
};
