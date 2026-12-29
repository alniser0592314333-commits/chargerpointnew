import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, Clock3, Loader2, RefreshCw, ShieldCheck } from 'lucide-react';
import { localDb, OutboxRecord } from '../../infrastructure/localDb/localDb';
import { authService } from '../../services/auth/authService';
import { globalSyncBridge } from '../../infrastructure/sync/syncBridge';
import { getOrdersForDay, reconcileAcceptedBusinessDay } from '../pages/dayOrdersStore';
import { createDayRepairSnapshot, getPayloadDayId, isExplicitlyOpenBusinessDay, isMissingDayCommand, isOrderCreationCommand, readAuthoritativeSyncCollection, resolveRepairDayId, resolveRepairOrderId, restoreMissingBusinessDayOnServer, syncAndVerifyDayOrder } from '../../infrastructure/sync/dayRepairService';
import { useI18n } from '../../i18n/i18nContext';
import { Button } from '../ui/Button';

type DayOrder = Awaited<ReturnType<typeof getOrdersForDay>>[number];
type RepairOrderState = 'waiting' | 'syncing' | 'synced' | 'failed';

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
}

export const SyncErrorRepairPage: React.FC<SyncErrorRepairPageProps> = ({ onOpenDay }) => {
  const { locale } = useI18n();
  const ar = locale === 'ar';
  const [days, setDays] = useState<RepairDay[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyDayId, setBusyDayId] = useState<string | null>(null);
  const [online, setOnline] = useState(typeof navigator === 'undefined' ? true : navigator.onLine);
  const [activeAdminId, setActiveAdminId] = useState('');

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
          dayId, date, orders, reason, serverDayId: marker?.serverDayId, openedOnServer: Boolean(marker?.serverDayId), expanded: Boolean(marker?.serverDayId), syncing: false, repaired: marker?.state === 'COMPLETE', incompleteOrderIds,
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
  }, [ar]);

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

  const toggleDay = (dayId: string) => setDays(current => current.map(day =>
    day.dayId === dayId ? { ...day, expanded: !day.expanded } : day
  ));

  const repairDay = async (dayId: string) => {
    const day = days.find(item => item.dayId === dayId);
    if (!day || !day.date || !online || busyDayId) return;
    setBusyDayId(dayId);
    const releaseBackgroundSync = globalSyncBridge.suspendBackgroundSync();
    let activeOrderId: string | null = null;
    let localRelinkCompleted = false;
    let canonicalDayId = '';
    let repairCommandId = '';
    let repairServerProcessedAt = '';
    let dayCreatedByRepair = false;
    let supersededDayCommandIds: string[] = [];
    const repairMarkerKey = 'day_sync_repair:' + dayId;
    setDays(current => current.map(item => item.dayId === dayId ? { ...item, syncing: true, expanded: true } : item));
    try {
      // A stalled background cycle must never leave the repair spinner running forever.
      await globalSyncBridge.waitForIdle(15000);
      const latestSession = await authService.getCurrentSession();
      const adminId = String((latestSession as any)?.userId ?? (latestSession as any)?.id ?? '');
      if (!adminId || adminId !== activeAdminId) throw new Error('تم تغيير الحساب؛ أوقفنا الإصلاح لحماية البيانات.');

      const effectiveDayId = String(day.serverDayId || day.dayId);
      const freshOrders = await getOrdersForDay(effectiveDayId, ar ? 'ar' : 'en');
      const sameSnapshot = JSON.stringify(createDayRepairSnapshot(freshOrders)) === JSON.stringify(createDayRepairSnapshot(day.orders));
      if (!sameSnapshot || freshOrders.length === 0) {
        throw new Error('تغيرت قائمة الطلبات أو عناصرها منذ تحميل الصفحة؛ أوقفنا الإصلاح. حدّث القائمة وأعد الفحص.');
      }

      // Keep the selected day visible across reloads if any step fails.
      await localDb.set('systemMetadata', repairMarkerKey, {
        key: repairMarkerKey,
        dayId,
        date: day.date,
        adminId,
        orderIds: day.orders.map(order => order.id),
        orderSnapshot: createDayRepairSnapshot(day.orders),
        state: 'IN_PROGRESS',
        updatedAt: new Date().toISOString(),
      });

      // The server transaction itself decides whether this date is absent,
      // already open under another UUID, or closed. No stale client read is
      // allowed to decide whether to create/reopen the parent day.
      const restored = await restoreMissingBusinessDayOnServer(day.date, dayId, adminId);
      canonicalDayId = restored.dayId;
      repairCommandId = restored.commandId;
      repairServerProcessedAt = restored.serverProcessedAt;
      dayCreatedByRepair = restored.created;
      supersededDayCommandIds = restored.supersededCommandIds;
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

      // One button now performs the complete safe sequence: open/confirm day,
      // send each order's own dependency chain, then verify server order + items.
      for (const order of ordered) {
        if (String(order.status || '').toLowerCase() === 'cancelled') continue;
        if (!order.items.length) throw new Error('الطلب ' + order.orderNumber + ' لا يحتوي عناصر محلية قابلة للتحقق؛ أوقفنا الإصلاح.');
        activeOrderId = order.id;
        setDays(current => current.map(item => item.dayId === dayId ? {
          ...item,
          orders: item.orders.map(candidate => candidate.id === order.id
            ? { ...candidate, state: 'syncing', shortStatus: ar ? 'جارٍ إرسال الطلب والتحقق منه' : 'Sending and verifying order', error: undefined }
            : candidate),
        } : item));
        await syncAndVerifyDayOrder({
          orderId: order.id,
          expectedDayId: canonicalDayId,
          expectedItems: order.items.map(item => ({
            id: item.id,
            deviceTypeId: item.deviceTypeId,
            totalPriceMinor: Number(item.priceMinor),
            hasCharger: item.hasCharger === true,
          })),
        }, adminId);
        setDays(current => current.map(item => item.dayId === dayId ? {
          ...item,
          orders: item.orders.map(candidate => candidate.id === order.id
            ? { ...candidate, state: 'synced', shortStatus: ar ? 'تم التحقق من الطلب وعناصره على الخادم' : 'Order and items verified on server' }
            : candidate),
        } : item));
        activeOrderId = null;
      }

      const verifiedSessionAfterSync = await authService.getCurrentSession();
      if (String((verifiedSessionAfterSync as any)?.userId ?? (verifiedSessionAfterSync as any)?.id ?? '') !== adminId) {
        throw new Error('تغير الحساب بعد المزامنة؛ لم نعتمد نتيجة الإصلاح.');
      }
      await localDb.set('systemMetadata', 'day_sync_repair:' + dayId, {
        key: 'day_sync_repair:' + dayId, dayId, date: day.date, serverDayId: canonicalDayId,
        adminId, repairCommandId, repairServerProcessedAt, dayCreatedByRepair, supersededDayCommandIds,
        orderIds: ordered.map(order => order.id), orderSnapshot: createDayRepairSnapshot(ordered),
        state: 'COMPLETE', updatedAt: new Date().toISOString(),
      });
      window.alert(ar ? 'اكتمل إصلاح اليوم والتحقق من طلباته وعناصرها على الخادم.' : 'Day repair completed and its orders and items were verified on the server.');
      onOpenDay(canonicalDayId, dayId);
    } catch (error: any) {
      const message = error?.message || 'تعذر إكمال إصلاح اليوم.';
      try {
        const repairMarkerKey = 'day_sync_repair:' + dayId;
        const existingMarker = await localDb.get<any>('systemMetadata', repairMarkerKey);
        if (existingMarker && existingMarker.adminId === activeAdminId) {
          await localDb.set('systemMetadata', repairMarkerKey, {
            ...existingMarker,
            serverDayId: localRelinkCompleted ? canonicalDayId : existingMarker.serverDayId,
            repairCommandId: repairCommandId || existingMarker.repairCommandId,
            repairServerProcessedAt: repairServerProcessedAt || existingMarker.repairServerProcessedAt,
            dayCreatedByRepair,
            supersededDayCommandIds: supersededDayCommandIds.length ? supersededDayCommandIds : existingMarker.supersededDayCommandIds,
            state: 'FAILED',
            lastError: message,
            updatedAt: new Date().toISOString(),
          });
        }
      } catch (markerError) {
        console.warn('Could not persist failed repair marker:', markerError);
      }
      setDays(current => current.map(item => item.dayId === dayId ? {
        ...item,
        reason: message,
        orders: activeOrderId
          ? item.orders.map(candidate => candidate.id === activeOrderId
            ? { ...candidate, state: 'failed', shortStatus: ar ? 'فشل الإصلاح' : 'Repair failed', error: message }
            : candidate)
          : item.orders,
      } : item));
      window.alert(message);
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
          {days.map(day => (
            <section key={day.dayId} className="overflow-hidden border-b border-gray-200/70 dark:border-[#24483f]/65">
              <button type="button" onClick={() => toggleDay(day.dayId)} className="flex w-full items-center justify-between gap-3 py-3.5 text-start hover:bg-gray-100/40 dark:hover:bg-[#0c312b]/35 transition-colors">
                <span className="min-w-0">
                  <span className="block text-base font-bold text-gray-900 dark:text-[#daf1de]">{day.date ? new Date(day.date + 'T12:00:00').toLocaleDateString(ar ? 'ar' : 'en', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : (ar ? 'تاريخ اليوم غير محدد' : 'Business date unavailable')}</span>
                  <span className="mt-1 block text-xs text-gray-500 dark:text-[#a8c5b5]">{day.orders.length} {ar ? 'طلبات' : 'orders'}</span>
                </span>
                {day.repaired
                  ? <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400"><CheckCircle2 className="h-4 w-4" />{ar ? 'سبق تأكيد فتح اليوم' : 'Previously confirmed'}</span>
                  : <span className="inline-flex items-center gap-1 text-xs font-semibold text-rose-700 dark:text-rose-400"><AlertTriangle className="h-4 w-4" />{ar ? 'يحتاج إصلاحاً' : 'Needs repair'}</span>}
                {day.expanded ? <ChevronUp className="h-4 w-4 shrink-0" /> : <ChevronDown className="h-4 w-4 shrink-0" />}
              </button>
              {day.expanded && (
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
