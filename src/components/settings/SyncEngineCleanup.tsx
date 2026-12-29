import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Loader2, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { localDb } from '../../infrastructure/localDb/localDb';
import { globalSyncBridge } from '../../infrastructure/sync/syncBridge';
import { globalSyncEngine } from '../pages/dayOrdersStore';
import { clearSyncDiagnosticJournal } from '../../infrastructure/sync/syncDiagnosticJournal';
import { useI18n } from '../../i18n/i18nContext';
import { Button } from '../ui/Button';

type CleanupSnapshot = {
  outbox: number;
  acceptedOutbox: number;
  unsafeOutbox: number;
  mutationSnapshots: number;
  overlays: number;
  history: number;
  syncState: string;
};

export const SyncEngineCleanup: React.FC = () => {
  const { locale } = useI18n();
  const ar = locale === 'ar';
  const [snapshot, setSnapshot] = useState<CleanupSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const inspect = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [outbox, snapshots, overlays, history, syncState] = await Promise.all([
        localDb.listOutbox(),
        localDb.listMutationSnapshots(),
        localDb.listOverlays(),
        localDb.listHistory(),
        localDb.getSyncState('global'),
      ]);
      setSnapshot({
        outbox: outbox.length,
        acceptedOutbox: outbox.filter(item => item.status === 'accepted' && Boolean(item.serverProcessedAt)).length,
        unsafeOutbox: outbox.filter(item => item.status !== 'accepted' || !item.serverProcessedAt).length,
        mutationSnapshots: snapshots.length,
        overlays: overlays.length,
        history: history.length,
        syncState: String(syncState?.status || 'UNKNOWN'),
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void inspect(); }, [inspect]);

  const blockedReason = !snapshot
    ? (ar ? 'تعذّر قراءة حالة المحرك.' : 'Could not inspect the engine.')
    : snapshot.unsafeOutbox > 0
      ? (ar ? 'يوجد أوامر غير مؤكدة أو لم يثبت قبولها على الخادم. يجب مزامنتها أو مصالحتها أولاً.' : 'Unverified or unresolved Outbox commands remain. Sync or reconcile them first.')
      : snapshot.mutationSnapshots > 0
        ? (ar ? 'توجد لقطات تراجع مرتبطة بعمليات؛ لن نحذفها.' : 'Mutation recovery snapshots still exist; they will not be removed.')
        : snapshot.overlays > 0
          ? (ar ? 'توجد تغييرات تفاؤلية غير محسومة؛ لن نحذفها.' : 'Unresolved optimistic overlays still exist; they will not be removed.')
          : snapshot.syncState !== 'READY'
            ? (ar ? 'يجب أن تكون آخر مزامنة مكتملة وحالة المحرك READY قبل التنظيف.' : 'The last sync must be complete and the engine state must be READY before cleanup.')
            : '';

  const runCleanup = async () => {
    if (blockedReason) return;
    setLoading(true);
    setError('');
    setMessage('');
    setConfirming(false);
    const releaseBackground = globalSyncBridge.suspendBackgroundSync();
    try {
      await globalSyncBridge.waitForIdle(120000);
      const [outbox, snapshots, overlays, state] = await Promise.all([
        localDb.listOutbox(),
        localDb.listMutationSnapshots(),
        localDb.listOverlays(),
        localDb.getSyncState('global'),
      ]);
      if (outbox.some(item => item.status !== 'accepted' || !item.serverProcessedAt) || snapshots.length || overlays.length || state?.status !== 'READY' || state?.reconciliationRequired || state?.cloudResetPending) {
        throw new Error(ar
          ? 'تغيرت حالة المحرك أثناء الفحص. أوقفنا التنظيف لحماية العمليات.'
          : 'Engine state changed during preflight. Cleanup was stopped to protect operations.');
      }
      if (state?.cloudResetPending || state?.status === 'INITIALIZING' || state?.status === 'RECONCILIATION_REQUIRED') {
        throw new Error(ar ? 'المصالحة مطلوبة قبل التنظيف.' : 'Reconciliation is required before cleanup.');
      }

      // Preserve the authoritative pull cursor and reset generation. They are
      // safety checkpoints, not disposable cache; zeroing them would trigger a
      // full replay and could disturb the local read model.
      await localDb.deleteVerifiedAcceptedOutbox(outbox.map(item => item.commandId));
      await localDb.clearSyncHistory();
      globalSyncEngine.resetRuntimeDiagnosticsWhenIdle();
      clearSyncDiagnosticJournal();
      setMessage(ar
        ? 'تم تنظيف المحرك. حُذفت فقط سجلات Outbox التي ثبت قبولها بعد المزامنة النهائية، ونُظّف السجل والتشخيص. بقيت بيانات التطبيق ونقاط التحقق محفوظة.'
        : 'Engine cleanup completed. Only Outbox entries proven accepted after final sync were removed; history and diagnostics were cleared. App data and safety checkpoints were preserved.');
      await inspect();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      releaseBackground();
      setLoading(false);
    }
  };

  const safeToClean = Boolean(snapshot && !blockedReason && !loading);

  return (
    <section className="space-y-4 rounded-2xl border border-gray-200 bg-white p-4 shadow-sm dark:border-[#24483f] dark:bg-[#102a24]" dir={ar ? 'rtl' : 'ltr'}>
      <div className="flex items-start gap-3">
        <div className="rounded-xl bg-emerald-50 p-2 text-emerald-700 dark:bg-[#193c31] dark:text-[#a9d4b2]">
          <RefreshCw className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-bold text-gray-900 dark:text-[#daf1de]">{ar ? 'تنظيف محرك المزامنة' : 'Sync engine cleanup'}</h2>
          <p className="mt-1 text-sm text-gray-600 dark:text-[#a8c5b5]">
            {ar ? 'ينظف سجل المحرك والتشخيص بعد التأكد من عدم وجود عمليات غير محسومة.' : 'Clean engine history and diagnostics only after confirming there are no unresolved operations.'}
          </p>
        </div>
      </div>

      {snapshot && (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {[
            [ar ? 'أوامر Outbox' : 'Outbox commands', snapshot.outbox],
            [ar ? 'مقبولة ومؤكدة' : 'Verified accepted', snapshot.acceptedOutbox],
            [ar ? 'غير محسومة' : 'Unresolved', snapshot.unsafeOutbox],
            [ar ? 'لقطات الاستعادة' : 'Recovery snapshots', snapshot.mutationSnapshots],
            [ar ? 'الطبقات التفاؤلية' : 'Optimistic overlays', snapshot.overlays],
            [ar ? 'سجل المزامنة' : 'Sync history', snapshot.history],
          ].map(([label, value]) => (
            <div key={String(label)} className="rounded-xl bg-gray-50 p-3 dark:bg-[#18352d]">
              <div className="text-xs text-gray-500 dark:text-[#a8c5b5]">{label}</div>
              <div className="mt-1 text-xl font-bold tabular-nums text-gray-900 dark:text-[#daf1de]">{value}</div>
            </div>
          ))}
        </div>
      )}

      <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-200">
        <div className="flex items-center gap-2 font-semibold"><ShieldAlert className="h-4 w-4" />{ar ? 'حماية البيانات' : 'Data protection'}</div>
        <p className="mt-1">
          {ar
            ? 'لا يحذف هذا الإجراء الزبائن أو الطلبات أو الأرصدة أو الأيام أو بيانات Supabase. ولا يصفر مؤشر التغييرات؛ لأنه نقطة تحقق تمنع إعادة تشغيل سجل الخادم بالكامل.'
            : 'This does not delete customers, orders, balances, business days, or Supabase data. It also preserves the change cursor to avoid replaying the entire server history.'}
        </p>
      </div>

      {blockedReason && (
        <p className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800 dark:bg-rose-950/30 dark:text-rose-200">{blockedReason}</p>
      )}
      {message && <p role="status" className="flex items-center gap-2 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200"><CheckCircle2 className="h-4 w-4" />{message}</p>}
      {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800 dark:bg-rose-950/30 dark:text-rose-200">{error}</p>}

      {confirming ? (
        <div className="space-y-3 rounded-xl border border-rose-200 p-3 dark:border-rose-900/60">
          <p className="text-sm font-semibold text-gray-900 dark:text-[#daf1de]">
            {ar ? 'تأكيد تنظيف سجل المزامنة والتشخيص؟ لا يمكن استعادة سجل التشخيص بعد حذفه.' : 'Clean sync history and diagnostics? The diagnostic journal cannot be restored after deletion.'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={runCleanup} disabled={!safeToClean}>{ar ? 'نعم، نظّف المحرك' : 'Yes, clean engine'}</Button>
            <Button variant="secondary" onClick={() => setConfirming(false)}>{ar ? 'إلغاء' : 'Cancel'}</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => void inspect()} disabled={loading} variant="secondary">
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {ar ? 'فحص الحالة' : 'Refresh inspection'}
          </Button>
          <Button onClick={() => setConfirming(true)} disabled={!safeToClean}>
            <Trash2 className="h-4 w-4" />{ar ? 'تنظيف محرك المزامنة' : 'Clean sync engine'}
          </Button>
        </div>
      )}
    </section>
  );
};
