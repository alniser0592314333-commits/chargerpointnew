import React, { useCallback, useState } from 'react';
import { AlertTriangle, CheckCircle2, RefreshCw, Search, Trash2, Cloud, ShieldCheck } from 'lucide-react';
import { invokeSupabaseRpc } from '../../services/supabase/client';
import { authService } from '../../services/auth/authService';
import { localDb } from '../../infrastructure/localDb/localDb';
import { globalSyncBridge } from '../../infrastructure/sync/syncBridge';
import { removeVerifiedLocalPhantomBusinessDay } from '../pages/dayOrdersStore';

type Row = Record<string, any>;
type DayAuditRow = {
  id: string;
  date: string;
  localOrderCount: number;
  remoteOrderCount: number;
  localTotalMinor: number;
  remoteTotalMinor: number;
  serverHasSameDate: boolean;
  safeToRemove: boolean;
  reason: string;
};

const unwrap = (value: any): any => Array.isArray(value) ? value[0] : value;
const dateOf = (row: Row): string => String(row.businessDate ?? row.business_date ?? row.date ?? (String(row.id || '').startsWith('day-') ? String(row.id).slice(4) : ''));

const createAuthoritativeReader = async (): Promise<(collection: string) => Promise<Row[]>> => {
  const { data: manifestData, error: manifestError } = await invokeSupabaseRpc<any>('begin_sync_bootstrap', {});
  if (manifestError) throw new Error('تعذر قراءة مرجع قاعدة البيانات الأصلية.');
  const manifest = unwrap(manifestData);
  if (Number(manifest?.schema_version) !== 2 || typeof manifest?.admin_id !== 'string' || !manifest.admin_id) {
    throw new Error('استجابة قاعدة البيانات الأصلية غير صالحة.');
  }
  const session = await authService.getCurrentSession();
  const activeAdminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
  if (!activeAdminId || activeAdminId !== manifest.admin_id) {
    throw new Error('هوية الحساب لا تطابق قاعدة البيانات التي أعادت البيانات؛ أوقفنا الفحص حمايةً للبيانات.');
  }

  return async (collection: string): Promise<Row[]> => {
    const rows: Row[] = [];
    let cursor: string | null = null;
    for (let pageNo = 0; pageNo < 10000; pageNo += 1) {
      const { data, error } = await invokeSupabaseRpc<any>('read_sync_bootstrap_page', {
        p_entity_type: collection,
        p_after_id: cursor,
        p_limit: 500,
      });
      if (error) throw new Error(`تعذرت قراءة ${collection} من قاعدة البيانات الأصلية.`);
      const page = unwrap(data);
      if (!page || page.entity_type !== collection || !Array.isArray(page.rows) || typeof page.has_more !== 'boolean') {
        throw new Error(`استجابة غير مكتملة أثناء قراءة ${collection}.`);
      }
      rows.push(...page.rows);
      if (!page.has_more) return rows;
      const next = typeof page.next_cursor === 'string' ? page.next_cursor : null;
      if (!next || next === cursor || page.rows.length !== 500) throw new Error(`توقف ترقيم صفحات ${collection} بشكل غير آمن.`);
      cursor = next;
    }
    throw new Error(`تجاوز فحص ${collection} الحد الآمن للصفحات.`);
  };
};

export const BusinessDayIntegrityCard: React.FC<{ locale: string }> = ({ locale }) => {
  const isArabic = locale === 'ar';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [rows, setRows] = useState<DayAuditRow[]>([]);
  const [checkedAt, setCheckedAt] = useState('');

  const runAudit = useCallback(async (syncFirst = false) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      if (syncFirst) await globalSyncBridge.requestManualSync();

      // Read a tenant-pinned authoritative cloud snapshot, then compare it with
      // IndexedDB. This audit never writes to the cloud or changes orders.
      const readRemote = await createAuthoritativeReader();
      const [remoteDays, remoteOrders, remoteItems, localDays, localOrders, localItems, outbox] = await Promise.all([
        readRemote('business_days'),
        readRemote('orders'),
        readRemote('order_items'),
        localDb.list<Row>('businessDays'),
        localDb.list<Row>('orders'),
        localDb.list<Row>('orderItems'),
        localDb.listOutbox(),
      ]);

      const remoteIds = new Set(remoteDays.map((day) => String(day.id)));
      const remoteDateSet = new Set(remoteDays.map(dateOf));
      const remoteOrderCounts = new Map<string, number>();
      const localOrderCounts = new Map<string, number>();
      const localOrderReferenceDayIds = new Set<string>();
      const remoteOrderDay = new Map<string, string>();
      const localOrderDay = new Map<string, string>();

      for (const order of remoteOrders) {
        const dayId = String(order.day_id ?? order.dayId ?? '');
        if (!dayId || String(order.status ?? order.order_status ?? '').toLowerCase() === 'cancelled') continue;
        remoteOrderCounts.set(dayId, (remoteOrderCounts.get(dayId) || 0) + 1);
        remoteOrderDay.set(String(order.id), dayId);
      }
      for (const order of localOrders) {
        const dayId = String(order.dayId ?? order.day_id ?? '');
        if (!dayId) continue;
        localOrderReferenceDayIds.add(dayId);
        if (String(order.status ?? order.order_status ?? '').toLowerCase() === 'cancelled') continue;
        localOrderCounts.set(dayId, (localOrderCounts.get(dayId) || 0) + 1);
        localOrderDay.set(String(order.id), dayId);
      }

      const remoteTotals = new Map<string, number>();
      const localTotals = new Map<string, number>();
      for (const item of remoteItems) {
        if (String(item.status ?? item.item_status ?? '').toLowerCase() === 'cancelled') continue;
        const dayId = remoteOrderDay.get(String(item.order_id ?? item.orderId ?? ''));
        if (dayId) remoteTotals.set(dayId, (remoteTotals.get(dayId) || 0) + Number(item.total_price_minor ?? item.totalPriceMinor ?? 0));
      }
      for (const item of localItems) {
        if (String(item.status ?? item.item_status ?? '').toLowerCase() === 'cancelled') continue;
        const dayId = localOrderDay.get(String(item.orderId ?? item.order_id ?? ''));
        if (dayId) localTotals.set(dayId, (localTotals.get(dayId) || 0) + Number(item.totalPriceMinor ?? item.total_price_minor ?? 0));
      }

      const outboxReferencesDay = (id: string) => outbox.some((command) => {
        if (['accepted', 'rejected', 'conflict'].includes(command.status)) return false;
        const payload = command.payload as Row | null;
        return command.aggregateId === id || payload?.dayId === id || payload?.day_id === id
          || payload?.businessDayId === id || payload?.business_day_id === id;
      });

      const localByDate = new Map<string, Row[]>();
      for (const day of localDays) {
        const date = dateOf(day);
        if (!date) continue;
        localByDate.set(date, [...(localByDate.get(date) || []), day]);
      }

      const report: DayAuditRow[] = [];
      for (const [date, group] of localByDate) {
        const serverRows = remoteDays.filter((day) => dateOf(day) === date);
        for (const day of group) {
          const id = String(day.id);
          const orderCount = localOrderCounts.get(id) || 0;
          const hasAnyOrderReference = localOrderReferenceDayIds.has(id);
          const serverHasId = remoteIds.has(id);
          const hasPending = outboxReferencesDay(id);
          const safe = !serverHasId && serverRows.length > 0 && !hasAnyOrderReference && !hasPending;
          const reason = serverHasId ? 'CANONICAL'
            : hasAnyOrderReference ? 'HAS_LOCAL_ORDERS'
            : hasPending ? 'PENDING_SYNC'
            : serverRows.length > 0 ? 'LOCAL_ONLY_EMPTY_DUPLICATE'
            : 'LOCAL_ONLY_UNCONFIRMED';
          report.push({
            id, date,
            localOrderCount: orderCount,
            remoteOrderCount: serverRows.length === 1 ? (remoteOrderCounts.get(String(serverRows[0].id)) || 0) : serverRows.reduce((sum, row) => sum + (remoteOrderCounts.get(String(row.id)) || 0), 0),
            localTotalMinor: localTotals.get(id) || 0,
            remoteTotalMinor: serverRows.reduce((sum, row) => sum + (remoteTotals.get(String(row.id)) || 0), 0),
            serverHasSameDate: serverRows.length > 0,
            safeToRemove: safe,
            reason,
          });
        }
      }

      // Include cloud-only dates so a missing local cache is not misreported as a phantom.
      for (const day of remoteDays) {
        const id = String(day.id);
        if (localDays.some((local) => String(local.id) === id)) continue;
        const date = dateOf(day);
        report.push({
          id, date, localOrderCount: 0,
          remoteOrderCount: remoteOrderCounts.get(id) || 0,
          localTotalMinor: 0, remoteTotalMinor: remoteTotals.get(id) || 0,
          serverHasSameDate: true, safeToRemove: false, reason: 'CLOUD_ONLY_MISSING_LOCAL',
        });
      }

      report.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
      setRows(report);
      setCheckedAt(new Date().toISOString());
      const safeCount = report.filter((row) => row.safeToRemove).length;
      const duplicateDates = Array.from(localByDate.entries()).filter(([, group]) => group.length > 1).length;
      setMessage(isArabic
        ? `اكتمل الفحص: ${duplicateDates} تاريخ مكرر محلياً، و${safeCount} سجل فارغ يمكن حذفه بأمان بعد تأكيدك.`
        : `Audit complete: ${duplicateDates} locally duplicated dates; ${safeCount} empty local records are safe removal candidates.`);
    } catch (err: any) {
      setError(err?.message || (isArabic ? 'تعذر فحص الأيام.' : 'Could not audit business days.'));
    } finally {
      setBusy(false);
    }
  }, [busy, isArabic]);

  const removeCandidate = async (row: DayAuditRow) => {
    if (!row.safeToRemove) return;
    const confirmed = window.confirm(isArabic
      ? `تأكيد حذف سجل اليوم المحلي الوهمي ${row.date}؟ لن تُحذف أي طلبات أو مبالغ، ولن يتغير اليوم الأصلي على الخادم.`
      : `Remove local-only empty day ${row.date}? No orders, amounts, or cloud records will be deleted.`);
    if (!confirmed) return;
    setBusy(true);
    setError('');
    try {
      const readRemote = await createAuthoritativeReader();
      const remoteDays = await readRemote('business_days');
      const result = await removeVerifiedLocalPhantomBusinessDay(row.id, remoteDays.map((day) => String(day.id)));
      if (!result.removed) throw new Error(result.reason || 'SAFE_LOCAL_DAY_REMOVAL_REFUSED');
      setMessage(isArabic ? 'تم حذف سجل اليوم المحلي الفارغ فقط. لم تتغير قاعدة البيانات الأصلية.' : 'Removed the empty local-only day record. Cloud data was not changed.');
      await runAudit(false);
    } catch (err: any) {
      setError(err?.message || (isArabic ? 'تعذر حذف السجل المحلي.' : 'Could not remove local record.'));
    } finally {
      setBusy(false);
    }
  };

  const reasonLabel = (reason: string) => {
    const labels: Record<string, string> = isArabic ? {
      CANONICAL: 'اليوم الأصلي الموجود على الخادم',
      HAS_LOCAL_ORDERS: 'محمي: مرتبط بطلبات محلية',
      PENDING_SYNC: 'محمي: توجد عملية بانتظار المزامنة',
      LOCAL_ONLY_EMPTY_DUPLICATE: 'سجل محلي زائد وفارغ',
      LOCAL_ONLY_UNCONFIRMED: 'محلي فقط؛ يحتاج مراجعة',
      CLOUD_ONLY_MISSING_LOCAL: 'موجود على الخادم وغير موجود محلياً',
    } : {
      CANONICAL: 'Canonical cloud day',
      HAS_LOCAL_ORDERS: 'Protected: local orders reference it',
      PENDING_SYNC: 'Protected: pending sync references it',
      LOCAL_ONLY_EMPTY_DUPLICATE: 'Extra empty local-only record',
      LOCAL_ONLY_UNCONFIRMED: 'Local-only; needs review',
      CLOUD_ONLY_MISSING_LOCAL: 'Exists in cloud but missing locally',
    };
    return labels[reason] || reason;
  };

  return (
    <section className="rounded-2xl border border-amber-200 dark:border-amber-900/60 bg-white dark:bg-[#071f1b] p-4 space-y-3">
      <div className="flex items-start gap-3">
        <div className="w-9 h-9 rounded-xl bg-amber-50 dark:bg-amber-950/40 flex items-center justify-center text-amber-700 dark:text-amber-300 shrink-0">
          <ShieldCheck className="w-4 h-4" />
        </div>
        <div className="min-w-0">
          <h3 className="text-sm font-bold text-gray-900 dark:text-[#daf1de]">{isArabic ? 'فحص الأيام المكررة والوهمية' : 'Business-day integrity check'}</h3>
          <p className="text-xs text-gray-500 dark:text-[#8eb698] mt-1">{isArabic
            ? 'يقارن الأيام والطلبات والمبالغ المحلية مع قاعدة البيانات الأصلية. لا يحذف أي طلب أو قيد مالي.'
            : 'Compares local days, orders and totals with the authoritative database. Never deletes orders or financial entries.'}</p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => runAudit(false)} className="inline-flex items-center gap-2 rounded-xl bg-emerald-700 text-white px-3 py-2 text-xs font-bold disabled:opacity-50">
          <Search className="w-4 h-4" />{busy ? (isArabic ? 'جارٍ الفحص...' : 'Checking...') : (isArabic ? 'فحص ومقارنة الأيام' : 'Audit days')}
        </button>
        <button type="button" disabled={busy} onClick={() => runAudit(true)} className="inline-flex items-center gap-2 rounded-xl border border-gray-300 dark:border-[#245047] px-3 py-2 text-xs font-bold text-gray-700 dark:text-[#daf1de] disabled:opacity-50">
          <RefreshCw className="w-4 h-4" />{isArabic ? 'مزامنة ثم فحص' : 'Sync then audit'}
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-red-600 dark:text-red-300">{error}</p>}
      {message && <p className="text-xs text-emerald-700 dark:text-emerald-300">{message}</p>}
      {checkedAt && <p className="text-[10px] text-gray-400">{isArabic ? 'آخر فحص: ' : 'Last checked: '}{new Date(checkedAt).toLocaleString(isArabic ? 'ar' : 'en')}</p>}
      {rows.length > 0 && (
        <div className="space-y-2">
          {rows.map((row) => (
            <div key={row.id} className="rounded-xl border border-gray-200 dark:border-[#19463e] p-3 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-sm font-bold text-gray-900 dark:text-[#daf1de]">{row.date}</p>
                  <p className="text-[11px] text-gray-500 dark:text-[#8eb698]">{reasonLabel(row.reason)}</p>
                </div>
                {row.safeToRemove
                  ? <span className="text-[10px] font-bold text-amber-700 dark:text-amber-300">{isArabic ? 'مرشح للحذف المحلي' : 'Safe local cleanup'}</span>
                  : <span className="text-[10px] text-gray-400">{isArabic ? 'محمي' : 'Protected'}</span>}
              </div>
              <div className="grid grid-cols-2 gap-2 text-[11px]">
                <div>{isArabic ? 'طلبات محلية' : 'Local orders'}: <b>{row.localOrderCount}</b></div>
                <div>{isArabic ? 'طلبات الخادم' : 'Cloud orders'}: <b>{row.remoteOrderCount}</b></div>
                <div>{isArabic ? 'إجمالي محلي' : 'Local total'}: <b>{(row.localTotalMinor / 100).toFixed(2)}</b></div>
                <div>{isArabic ? 'إجمالي الخادم' : 'Cloud total'}: <b>{(row.remoteTotalMinor / 100).toFixed(2)}</b></div>
              </div>
              {row.safeToRemove && (
                <button type="button" disabled={busy} onClick={() => removeCandidate(row)} className="inline-flex items-center gap-2 rounded-lg border border-red-200 dark:border-red-900 px-3 py-2 text-xs font-bold text-red-700 dark:text-red-300 disabled:opacity-50">
                  <Trash2 className="w-3.5 h-3.5" />{isArabic ? 'حذف السجل المحلي الفارغ' : 'Remove empty local record'}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {rows.length === 0 && checkedAt && <p className="text-xs text-gray-500">{isArabic ? 'لم يتم العثور على سجلات لعرضها.' : 'No records to display.'}</p>}
    </section>
  );
};
