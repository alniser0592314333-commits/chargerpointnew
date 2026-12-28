import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, Clock3, Loader2, RefreshCw, ShieldCheck } from 'lucide-react';
import { localDb, OutboxRecord } from '../../infrastructure/localDb/localDb';
import { authService } from '../../services/auth/authService';
import { globalSyncBridge } from '../../infrastructure/sync/syncBridge';
import { getOrdersForDay, reconcileAcceptedBusinessDay, restoreMissingBusinessDay } from '../pages/dayOrdersStore';
import { createDayRepairSnapshot, hasAcceptedDayCreatorEvidence, isExplicitlyOpenBusinessDay, readAuthoritativeSyncCollection } from '../../infrastructure/sync/dayRepairService';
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

const getPayloadDayId = (item: OutboxRecord): string => {
  const payload = (item.payload || {}) as any;
  return String(payload.dayId || payload.day_id || payload.businessDayId || payload.business_day_id || '');
};
const getPayloadOrderId = (item: OutboxRecord): string => {
  const payload = (item.payload || {}) as any;
  return String(payload.orderId || payload.order_id ||
    (item.aggregateType === 'orders' ? item.aggregateId : '') ||
    (item.commandType === 'CREATE_ORDER' ? item.aggregateId : ''));
};

export const resolveRepairOrderId = (item: OutboxRecord, localOrderItems: any[]): string => {
  const payloadOrderId = getPayloadOrderId(item);
  if (payloadOrderId) return payloadOrderId;
  if (item.commandType === 'ADD_ORDER_ITEM' && item.aggregateType === 'order_items') {
    const localItem = localOrderItems.find(row => String(row.id) === String(item.aggregateId));
    return String(localItem?.orderId || localItem?.order_id || '');
  }
  return '';
};
const isOrderCreationCommand = (item: OutboxRecord): boolean =>
  item.commandType === 'CREATE_ORDER' || item.commandType === 'ADD_ORDER_ITEM';

export const resolveRepairDayId = (item: OutboxRecord, localOrders: any[], localOrderItems: any[] = []): string => {
  const payloadDayId = getPayloadDayId(item);
  if (payloadDayId) return payloadDayId;
  const orderId = resolveRepairOrderId(item, localOrderItems);
  const localOrder = localOrders.find(order => String(order.id) === orderId);
  const localDayId = String(localOrder?.dayId || localOrder?.day_id || '');
  return localDayId || 'unresolved:' + (orderId || item.commandId);
};

export const isMissingDayCommand = (item: OutboxRecord, history: any, outboxById: Map<string, OutboxRecord>, localOrders: any[], localOrderItems: any[] = []): boolean => {
  if (!['CREATE_ORDER', 'ADD_ORDER_ITEM'].includes(item.commandType) || item.status === 'accepted') return false;
  const error = String(item.lastError || history?.errorMessage || '') + ' ' + String(history?.errorClass || '');
  if (/MISSING_BUSINESS_DAY|business day not found|orders_day_id_fkey|missing business day/i.test(error)) return true;
  const payload = (item.payload || {}) as any;
  const orderId = resolveRepairOrderId(item, localOrderItems);
  const localOrder = item.commandType === 'ADD_ORDER_ITEM'
    ? localOrders.find(order => String(order.id) === orderId)
    : undefined;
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
      const repairMarkers = metadata.filter(item => String(item.key || '').startsWith('day_sync_repair:') && item.adminId === adminId && item.state !== 'COMPLETE');
      for (const marker of repairMarkers) {
        const dayId = String(marker.dayId || '');
        if (!dayId || dayGroups.has(dayId)) continue;
        dayGroups.set(dayId, owned.filter(item => getPayloadDayId(item) === dayId && item.commandType === 'CREATE_ORDER'));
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
        const reason = dayId.startsWith('unresolved:')
          ? (ar ? 'تعذر تحديد يوم العمل الأصلي لهذا الأمر (' + roots.map(item => item.commandId).join('، ') + '). الفحص كشف المشكلة لكنه لن ينشئ يوماً بتاريخ تخميني.' : 'The original business day could not be resolved for command ' + roots.map(item => item.commandId).join(', ') + '. The issue is visible, but no day will be created from a guessed date.')
          : roots.map(item => String(item.lastError || historyByCommand.get(item.commandId)?.errorMessage || '')).find(Boolean) ||
            (ar ? 'الطلب مرتبط بيوم عمل لم يتأكد وجوده على الخادم.' : 'The order references a business day not confirmed on the server.');
        nextDays.push({
          dayId, date, orders, reason, serverDayId: marker?.serverDayId, openedOnServer: Boolean(marker?.serverDayId), expanded: Boolean(marker?.serverDayId), syncing: false, repaired: Boolean(marker?.serverDayId), incompleteOrderIds,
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
    try {
      await globalSyncBridge.waitForIdle();
      const latestSession = await authService.getCurrentSession();
      const adminId = String((latestSession as any)?.userId ?? (latestSession as any)?.id ?? '');
      if (!adminId || adminId !== activeAdminId) throw new Error('تم تغيير الحساب؛ أوقفنا الإصلاح لحماية البيانات.');

      // The page list was collected before the repair lock. Re-read the local
      // day snapshot after background sync is idle and refuse to act on stale IDs.
      const effectiveDayId = String(day.serverDayId || day.dayId);
      const freshOrders = await getOrdersForDay(effectiveDayId, ar ? 'ar' : 'en');
      const sameSnapshot = JSON.stringify(createDayRepairSnapshot(freshOrders)) === JSON.stringify(createDayRepairSnapshot(day.orders));
      if (!sameSnapshot || freshOrders.length === 0) {
        throw new Error('تغيرت قائمة الطلبات أو عناصرها منذ تحميل الصفحة؛ أوقفنا الإصلاح. حدّث القائمة وأعد الفحص.');
      }

      const remoteDays = await readAuthoritativeSyncCollection('business_days');
      const original = remoteDays.find(row => String(row.id) === dayId);
      const matchingDays = remoteDays.filter(row => String(row.business_date || row.businessDate || '') === day.date);
      if (matchingDays.length > 1) throw new Error('وجد الخادم أكثر من يوم واحد بنفس التاريخ؛ أوقفنا الإصلاح لمنع ربط الطلبات بسجل غير صحيح.');
      const matching = matchingDays[0];
      const serverDay = original || matching;
      if (serverDay) {
        const serverDate = String(serverDay.business_date || serverDay.businessDate || '');
        if (serverDate !== day.date) throw new Error('معرّف اليوم الأصلي على الخادم مرتبط بتاريخ مختلف؛ لم نغيّر الطلبات.');
        if (!isExplicitlyOpenBusinessDay(serverDay)) {
          throw new Error('تعذر إثبات أن اليوم مفتوح على الخادم؛ لم نربط الطلبات به.');
        }
        const canonicalId = String(serverDay.id || '').trim();
        if (!canonicalId) throw new Error('سجل اليوم على الخادم لا يحتوي على معرّف صالح؛ أوقفنا الإصلاح.');
        const now = new Date().toISOString();
        await reconcileAcceptedBusinessDay({
          commandId: '', commandType: 'OPEN_DAY', aggregateType: 'business_days', aggregateId: dayId,
          payload: { id: dayId, businessDate: day.date }, status: 'accepted', retryCount: 0,
          createdAt: now, deviceId: '', actorAdminId: adminId,
        } as OutboxRecord, {
          success: true,
          result: { businessDayId: canonicalId, businessDay: {
            id: canonicalId, businessDate: day.date, isClosed: false,
            status: 'OPEN', createdAt: serverDay.created_at || serverDay.createdAt || now,
            updatedAt: serverDay.updated_at || serverDay.updatedAt || now, version: Number(serverDay.version || 1),
          } },
          rpcReached: true,
        });
        await localDb.set('systemMetadata', 'day_sync_repair:' + dayId, { key: 'day_sync_repair:' + dayId, dayId, date: day.date, serverDayId: canonicalId, adminId, orderIds: freshOrders.map(order => order.id), orderSnapshot: createDayRepairSnapshot(freshOrders), state: 'DAY_OPENED', updatedAt: new Date().toISOString() });
        setDays(current => current.map(item => item.dayId === dayId
          ? { ...item, serverDayId: canonicalId, openedOnServer: true, repaired: true } : item));
        return;
      }

      const restored = await restoreMissingBusinessDay(day.date, dayId, adminId);
      if (!restored.commandId) throw new Error('تم إنشاء أمر فتح اليوم محلياً دون معرّف يمكن تتبعه؛ أوقفنا المتابعة.');
      await globalSyncBridge.requestManualSync([restored.commandId]);
      const afterDays = await readAuthoritativeSyncCollection('business_days');
      const createdMatches = afterDays.filter(row => String(row.business_date || row.businessDate || '') === day.date);
      if (createdMatches.length !== 1) {
        throw new Error(createdMatches.length > 1
          ? 'ظهر أكثر من يوم بنفس التاريخ بعد محاولة الإصلاح؛ أوقفنا الربط لمنع التكرار.'
          : 'لم يصل تأكيد موثوق من الخادم بإنشاء اليوم. بقيت الطلبات كما هي ولم نبدأ مزامنتها.');
      }
      const created = createdMatches[0];
      if (!String(created.id || '').trim() || String(created.business_date || created.businessDate || '') !== day.date) {
        throw new Error('سجل اليوم الذي أعاده الخادم غير مكتمل؛ لم نبدأ مزامنة الطلبات.');
      }
      if (!isExplicitlyOpenBusinessDay(created)) {
        throw new Error('لم نستطع إثبات أن اليوم الذي أنشأه الخادم مفتوح؛ لم نبدأ مزامنة الطلبات.');
      }
      const currentCreator = await localDb.getOutbox(restored.commandId);
      const creatorHistory = await localDb.getHistoryByCommandId(restored.commandId);
      const creatorAccepted = hasAcceptedDayCreatorEvidence(currentCreator?.status, creatorHistory?.state);
      if (!creatorAccepted) {
        const creatorState = currentCreator?.status || creatorHistory?.state || 'NOT_FOUND';
        throw new Error('لم نجد دليلاً محلياً موثوقاً على قبول أمر فتح اليوم؛ حالة الأمر: ' + creatorState + '. لم نبدأ مزامنة الطلبات.');
      }
      await localDb.set('systemMetadata', 'day_sync_repair:' + dayId, { key: 'day_sync_repair:' + dayId, dayId, date: day.date, serverDayId: String(created.id), adminId, orderIds: freshOrders.map(order => order.id), orderSnapshot: createDayRepairSnapshot(freshOrders), state: 'DAY_OPENED', updatedAt: new Date().toISOString() });
      setDays(current => current.map(item => item.dayId === dayId
        ? { ...item, serverDayId: String(created.id), openedOnServer: true, repaired: true } : item));
    } catch (error: any) {
      window.alert(error?.message || 'تعذر فتح اليوم على الخادم.');
    } finally {
      releaseBackgroundSync();
      setBusyDayId(null);
      await loadDays();
    }
  };

  const dayCount = useMemo(() => days.length, [days]);
  const orderCount = useMemo(() => days.reduce((sum, day) => sum + day.orders.length, 0), [days]);

  return (
    <div className="mx-auto w-full max-w-5xl space-y-5" dir={ar ? 'rtl' : 'ltr'}>
      <header className="space-y-1 border-b border-gray-200 dark:border-[#24483f] pb-4">
        <h1 className="text-xl font-bold text-gray-900 dark:text-[#daf1de]">{ar ? 'إصلاح أخطاء المزامنة' : 'Sync Error Repair'}</h1>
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
        <div className="space-y-3">
          {days.map(day => (
            <section key={day.dayId} className="overflow-hidden border-b border-gray-200 dark:border-[#24483f]">
              <button type="button" onClick={() => toggleDay(day.dayId)} className="flex w-full items-center justify-between gap-3 py-4 text-start">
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
                <div className="space-y-4 pb-5">
                  <div className="border-t-2 border-rose-400/80 bg-rose-50/70 dark:bg-rose-950/15 px-3 py-3">
                    <p className="text-xs font-semibold text-rose-800 dark:text-rose-300">{ar ? 'سبب تعطل مزامنة هذا اليوم' : 'Why this day is not syncing'}</p>
                    <p className="mt-1 text-sm text-gray-700 dark:text-gray-200">{/MISSING_BUSINESS_DAY|business day not found|orders_day_id_fkey/i.test(day.reason)
                      ? (ar ? 'الطلبات تشير إلى يوم عمل غير موجود أو غير مؤكد على الخادم.' : 'The orders reference a business day that is missing or not confirmed on the server.')
                      : day.reason}</p>
                    {!day.date && <p className="mt-2 text-xs font-semibold text-amber-700 dark:text-amber-300">{ar ? 'تاريخ اليوم الأصلي غير موجود في البيانات المحلية. أوقفنا الإنشاء حتى لا ننشئ اليوم بتاريخ خاطئ.' : 'The original business date is missing locally. Creation is disabled to avoid opening the wrong date.'}</p>}
                    {day.openedOnServer && <p className="mt-2 text-xs font-semibold text-emerald-700 dark:text-emerald-400">{ar ? 'سبق تأكيد وجود اليوم على الخادم. سيعاد التحقق منه قبل إرسال أي طلب.' : 'The day was previously confirmed on the server. It will be re-verified before any order is sent.'}</p>}
                    {day.incompleteOrderIds.length > 0 && <p className="mt-2 text-xs font-semibold text-rose-700 dark:text-rose-300">{ar ? 'هناك ' + day.incompleteOrderIds.length + ' طلبات مسجلة في Outbox ولا تظهر في بيانات اليوم المحلية. أوقفنا الإصلاح حتى لا نترك طلبات خارج التسلسل.' : day.incompleteOrderIds.length + ' orders exist in the Outbox but are missing from the local day list. Repair is paused to avoid skipping them.'}</p>}
                  </div>
                  <div className="divide-y divide-gray-100 dark:divide-[#24483f]">
                    {day.orders.map((order, index) => (
                      <div key={order.id} className={'flex items-center justify-between gap-3 py-3 ' + (order.state === 'synced' ? 'bg-emerald-50/60 dark:bg-emerald-950/15 px-2 rounded-md' : '')}>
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
                  {!day.openedOnServer ? (
                    <Button type="button" onClick={() => void repairDay(day.dayId)} disabled={!day.date || day.incompleteOrderIds.length > 0 || !online || Boolean(busyDayId)} className="w-full">
                      {busyDayId === day.dayId ? <><Loader2 className="h-4 w-4 animate-spin" />{ar ? 'جارٍ فحص وفتح اليوم…' : 'Checking and opening day…'}</> : ar ? 'أصلح الآن' : 'Repair now'}
                    </Button>
                  ) : (
                    <div className="space-y-2">
                      <div className="flex items-center gap-2 text-xs font-semibold text-emerald-700 dark:text-emerald-400"><ShieldCheck className="h-4 w-4" />{ar ? 'يوجد تأكيد سابق لليوم؛ سيعاد فحصه قبل المزامنة' : 'Prior day confirmation exists; it will be checked again before sync'}</div>
                      <Button type="button" onClick={() => onOpenDay(day.serverDayId || day.dayId, day.dayId)} disabled={day.incompleteOrderIds.length > 0 || !online || Boolean(busyDayId) || day.syncing} className="w-full">
                        {busyDayId === day.dayId ? <><Loader2 className="h-4 w-4 animate-spin" />{ar ? 'جارٍ مزامنة الطلبات بالتسلسل…' : 'Syncing orders in sequence…'}</> : <><RefreshCw className="h-4 w-4" />{ar ? 'مزامنة اليوم' : 'Sync day'}</>}
                      </Button>
                    </div>
                  )}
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
