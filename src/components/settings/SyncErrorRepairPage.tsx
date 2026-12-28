import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, Clock3, Loader2, RefreshCw, ShieldCheck } from 'lucide-react';
import { localDb, OutboxRecord } from '../../infrastructure/localDb/localDb';
import { authService } from '../../services/auth/authService';
import { invokeSupabaseRpc } from '../../services/supabase/client';
import { globalSyncBridge } from '../../infrastructure/sync/syncBridge';
import { getOrdersForDay, reconcileAcceptedBusinessDay, restoreMissingBusinessDay } from '../pages/dayOrdersStore';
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
}

const readAuthoritativeCollection = async (entityType: string): Promise<any[]> => {
  const unwrap = (value: any) => Array.isArray(value) ? value[0] : value;
  const { data: manifestData, error: manifestError } = await invokeSupabaseRpc<any>('begin_sync_bootstrap', {});
  if (manifestError) throw new Error('تعذر التحقق من قاعدة البيانات الأصلية.');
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
    const { data, error } = await invokeSupabaseRpc<any>('read_sync_bootstrap_page', {
      p_entity_type: entityType, p_after_id: cursor, p_limit: 500,
    });
    if (error) throw new Error('تعذرت قراءة ' + entityType + ' من قاعدة البيانات الأصلية.');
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
const isOrderCreationCommand = (item: OutboxRecord): boolean =>
  item.commandType === 'CREATE_ORDER' || item.commandType === 'ADD_ORDER_ITEM';

const isMissingDayCommand = (item: OutboxRecord, history?: any): boolean => {
  if (item.commandType !== 'CREATE_ORDER' || item.status === 'accepted') return false;
  const error = String(item.lastError || history?.errorMessage || '');
  return /MISSING_BUSINESS_DAY|business day not found|orders_day_id_fkey|missing business day/i.test(error) ||
    (item.status === 'blocked' && Boolean(getPayloadDayId(item)) && /waiting for dependencies/i.test(error));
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

export const SyncErrorRepairPage: React.FC = () => {
  const { locale } = useI18n();
  const ar = locale === 'ar';
  const [days, setDays] = useState<RepairDay[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyDayId, setBusyDayId] = useState<string | null>(null);
  const [online, setOnline] = useState(typeof navigator === 'undefined' ? true : navigator.onLine);
  const [activeAdminId, setActiveAdminId] = useState('');

  const loadDays = useCallback(async () => {
    setLoading(true);
    try {
      const session = await authService.getCurrentSession();
      const adminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
      if (!adminId) throw new Error('تعذر تحديد الحساب الحالي.');
      setActiveAdminId(adminId);
      const [outbox, history, localDays, metadata] = await Promise.all([
        localDb.listOutbox(),
        localDb.listHistory(),
        localDb.list<any>('businessDays'),
        localDb.list<any>('systemMetadata'),
      ]);
      const historyByCommand = new Map(history.map(item => [item.commandId, item]));
      const owned = outbox.filter(item => item.actorAdminId === adminId);
      const dayGroups = new Map<string, OutboxRecord[]>();
      for (const item of owned) {
        if (!isMissingDayCommand(item, historyByCommand.get(item.commandId))) continue;
        const dayId = getPayloadDayId(item);
        if (!dayId) continue;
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
        const ordered = [...dayOrders].sort((a, b) => (a.orderNumber || 0) - (b.orderNumber || 0));
        const orders: RepairOrder[] = ordered.map(order => {
          const commands = owned.filter(item => getPayloadOrderId(item) === order.id && isOrderCreationCommand(item));
          const blockedCommand = commands.find(item => item.status === 'blocked');
          const latestCommand = commands.find(item => item.status !== 'accepted');
          return {
            ...order,
            commandIds: commands.filter(item => item.status !== 'accepted').map(item => item.commandId),
            state: 'waiting',
            shortStatus: blockedCommand ? statusLabel(blockedCommand.status, ar) : latestCommand ? statusLabel(latestCommand.status, ar) : (ar ? 'بانتظار التحقق' : 'Awaiting verification'),
            dependencyHint: blockedCommand?.dependencyCommandId || blockedCommand?.dependencyCommandIds?.[0] || undefined,
          };
        });
        const reason = roots.map(item => String(item.lastError || historyByCommand.get(item.commandId)?.errorMessage || '')).find(Boolean) ||
          (ar ? 'الطلب مرتبط بيوم عمل لم يتأكد وجوده على الخادم.' : 'The order references a business day not confirmed on the server.');
        nextDays.push({
          dayId, date, orders, reason, serverDayId: marker?.serverDayId, openedOnServer: Boolean(marker?.serverDayId), expanded: false, syncing: false, repaired: Boolean(marker?.serverDayId),
        });
      }
      nextDays.sort((a, b) => b.date.localeCompare(a.date));
      setDays(nextDays);
    } catch (error: any) {
      console.error('Could not load day sync repair workspace:', error);
      setDays([]);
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
      const remoteDays = await readAuthoritativeCollection('business_days');
      const original = remoteDays.find(row => String(row.id) === dayId);
      const matchingDays = remoteDays.filter(row => String(row.business_date || row.businessDate || '') === day.date);
      if (matchingDays.length > 1) throw new Error('وجد الخادم أكثر من يوم واحد بنفس التاريخ؛ أوقفنا الإصلاح لمنع ربط الطلبات بسجل غير صحيح.');
      const matching = matchingDays[0];
      const serverDay = original || matching;
      if (serverDay) {
        const serverDate = String(serverDay.business_date || serverDay.businessDate || '');
        if (serverDate !== day.date) throw new Error('معرّف اليوم الأصلي على الخادم مرتبط بتاريخ مختلف؛ لم نغيّر الطلبات.');
        if (Boolean(serverDay.is_closed || serverDay.isClosed || String(serverDay.status || '').toUpperCase() === 'CLOSED')) {
          throw new Error('اليوم موجود على الخادم لكنه مغلق؛ لم نربط الطلبات به.');
        }
        const canonicalId = String(serverDay.id);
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
        await localDb.set('systemMetadata', 'day_sync_repair:' + dayId, { key: 'day_sync_repair:' + dayId, dayId, date: day.date, serverDayId: canonicalId, adminId, state: 'DAY_OPENED', updatedAt: new Date().toISOString() });
        setDays(current => current.map(item => item.dayId === dayId
          ? { ...item, serverDayId: canonicalId, openedOnServer: true, repaired: true } : item));
        return;
      }

      const restored = await restoreMissingBusinessDay(day.date, dayId, adminId);
      if (!restored.commandId) throw new Error('تم إنشاء أمر فتح اليوم محلياً دون معرّف يمكن تتبعه؛ أوقفنا المتابعة.');
      await globalSyncBridge.requestManualSync([restored.commandId]);
      const afterDays = await readAuthoritativeCollection('business_days');
      const created = afterDays.find(row => String(row.business_date || row.businessDate || '') === day.date);
      if (!created || String(created.business_date || created.businessDate || '') !== day.date) {
        throw new Error('لم يصل تأكيد موثوق من الخادم بإنشاء اليوم. بقيت الطلبات كما هي ولم نبدأ مزامنتها.');
      }
      if (Boolean(created.is_closed || created.isClosed || String(created.status || '').toUpperCase() === 'CLOSED')) {
        throw new Error('أنشأ الخادم اليوم بحالة مغلقة؛ لم نبدأ مزامنة الطلبات.');
      }
      const currentCreator = (await localDb.getOutbox(restored.commandId));
      if (currentCreator && currentCreator.status !== 'accepted') {
        throw new Error('الخادم لم يؤكد قبول أمر فتح اليوم؛ حالة الأمر: ' + currentCreator.status + '.');
      }
      await localDb.set('systemMetadata', 'day_sync_repair:' + dayId, { key: 'day_sync_repair:' + dayId, dayId, date: day.date, serverDayId: String(created.id), adminId, state: 'DAY_OPENED', updatedAt: new Date().toISOString() });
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

  const syncDay = async (dayId: string) => {
    const day = days.find(item => item.dayId === dayId);
    if (!day || !day.openedOnServer || !online || busyDayId) return;
    setBusyDayId(dayId);
    const releaseBackgroundSync = globalSyncBridge.suspendBackgroundSync();
    try {
      await globalSyncBridge.waitForIdle();
      const remoteDays = await readAuthoritativeCollection('business_days');
      const canonicalDay = remoteDays.find(row => String(row.id) === day.serverDayId || String(row.business_date || '') === day.date);
      if (!canonicalDay || String(canonicalDay.id) !== day.serverDayId) {
        throw new Error('لم يعد اليوم مؤكداً على الخادم؛ أوقفنا إرسال الطلبات.');
      }
      const refreshedOrders = await getOrdersForDay(day.serverDayId || dayId, ar ? 'ar' : 'en');
      const sortedOrders = [...refreshedOrders].sort((a, b) => (a.orderNumber || 0) - (b.orderNumber || 0));
      setDays(current => current.map(item => item.dayId === dayId
        ? { ...item, syncing: true, orders: item.orders.map(order => ({ ...order, state: 'waiting', error: undefined })) } : item));

      for (const order of sortedOrders) {
        const session = await authService.getCurrentSession();
        const currentAdminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
        if (currentAdminId !== activeAdminId) throw new Error('تغير الحساب أثناء مزامنة اليوم؛ أوقفنا العملية.');
        const allCommands = (await localDb.listOutbox()).filter(item =>
          item.actorAdminId === activeAdminId && isOrderCreationCommand(item) &&
          getPayloadOrderId(item) === order.id &&
          item.status !== 'accepted'
        );
        const commandIds = allCommands.map(item => item.commandId);
        setDays(current => current.map(item => item.dayId === dayId
          ? { ...item, orders: item.orders.map(row => row.id === order.id ? { ...row, state: 'syncing' } : row) } : item));
        if (commandIds.length) await globalSyncBridge.requestManualSync(commandIds);

        const [serverOrders, serverItems] = await Promise.all([
          readAuthoritativeCollection('orders'),
          readAuthoritativeCollection('order_items'),
        ]);
        const serverOrder = serverOrders.find(row => String(row.id) === order.id && !row.deleted_at);
        const expectedItemCount = order.items.filter(item => item && item.id).length;
        const actualItemCount = serverItems.filter(row =>
          String(row.order_id || row.orderId || '') === order.id &&
          !row.deleted_at && String(row.status || '').toLowerCase() !== 'cancelled'
        ).length;
        const latestCommands = (await localDb.listOutbox()).filter(item =>
          item.actorAdminId === activeAdminId && !isFinancialCommand(item) && getPayloadOrderId(item) === order.id
        );
        const unresolved = latestCommands.filter(item => item.status !== 'accepted');
        if (!serverOrder || actualItemCount !== expectedItemCount || unresolved.length > 0) {
          const details = !serverOrder ? 'لم يظهر الطلب في قاعدة البيانات.' :
            actualItemCount !== expectedItemCount ? 'عدد عناصر الطلب على الخادم لا يطابق العدد المحلي.' :
              'بقيت أوامر تابعة غير مقبولة: ' + unresolved.map(item => item.commandType + ' (' + item.status + ')').join('، ');
          setDays(current => current.map(item => item.dayId === dayId
            ? { ...item, orders: item.orders.map(row => row.id === order.id ? { ...row, state: 'failed', error: details } : row) } : item));
          throw new Error('تعذرت مزامنة الطلب رقم ' + (order.orderNumber || '—') + ': ' + details);
        }
        setDays(current => current.map(item => item.dayId === dayId
          ? { ...item, orders: item.orders.map(row => row.id === order.id ? { ...row, state: 'synced', error: undefined } : row) } : item));
      }
      await localDb.remove('systemMetadata', 'day_sync_repair:' + dayId);
      setDays(current => current.map(item => item.dayId === dayId ? { ...item, syncing: false, repaired: true } : item));
    } catch (error: any) {
      window.alert(error?.message || 'تعذرت مزامنة هذا اليوم بالكامل.');
    } finally {
      setDays(current => current.map(item => item.dayId === dayId ? { ...item, syncing: false } : item));
      releaseBackgroundSync();
      setBusyDayId(null);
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
                  ? <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400"><CheckCircle2 className="h-4 w-4" />{ar ? 'اليوم مؤكد على الخادم' : 'Day confirmed'}</span>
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
                    <Button type="button" onClick={() => void repairDay(day.dayId)} disabled={!day.date || !online || Boolean(busyDayId)} className="w-full">
                      {busyDayId === day.dayId ? <><Loader2 className="h-4 w-4 animate-spin" />{ar ? 'جارٍ فحص وفتح اليوم…' : 'Checking and opening day…'}</> : ar ? 'أصلح الآن' : 'Repair now'}
                    </Button>
                  ) : (
                    <div className="space-y-2">
                      <div className="flex items-center gap-2 text-xs font-semibold text-emerald-700 dark:text-emerald-400"><ShieldCheck className="h-4 w-4" />{ar ? 'تم تأكيد وجود اليوم على الخادم' : 'The day is confirmed on the server'}</div>
                      <Button type="button" onClick={() => void syncDay(day.dayId)} disabled={!online || Boolean(busyDayId) || day.syncing} className="w-full">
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
