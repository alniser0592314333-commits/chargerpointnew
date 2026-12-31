import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Loader2, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { localDb } from '../../infrastructure/localDb/localDb';
import { authService } from '../../services/auth/authService';
import { globalSyncBridge } from '../../infrastructure/sync/syncBridge';
import { globalSyncEngine } from '../pages/dayOrdersStore';
import { clearSyncDiagnosticJournal, getSyncDiagnosticJournal } from '../../infrastructure/sync/syncDiagnosticJournal';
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
  const [bin, setBin] = useState('');

  const inspect = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      // IndexedDB can leave open()/hydration pending indefinitely when another
      // tab holds an older connection during a version upgrade. Never leave the
      // inspection spinner (and both actions) disabled forever in that case.
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const inspection = Promise.all([
        localDb.listOutbox(),
        localDb.listMutationSnapshots(),
        localDb.listOverlays(),
        localDb.listHistory(),
        localDb.getSyncState('global'),
      ]);
      const timeout = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('LOCAL_DB_INSPECTION_TIMEOUT: close other ChargerPoint tabs/windows, then reload and inspect again. No cleanup was performed.')), 15000);
      });
      let outbox: Awaited<ReturnType<typeof localDb.listOutbox>>;
      let snapshots: Awaited<ReturnType<typeof localDb.listMutationSnapshots>>;
      let overlays: Awaited<ReturnType<typeof localDb.listOverlays>>;
      let history: Awaited<ReturnType<typeof localDb.listHistory>>;
      let syncState: Awaited<ReturnType<typeof localDb.getSyncState>>;
      try {
        [outbox, snapshots, overlays, history, syncState] = await Promise.race([inspection, timeout]);
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
      }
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
    : '';
  const runCleanup = async () => {
    if (blockedReason || !/^\d{4,}$/.test(bin.trim())) {
      setError(ar ? 'أدخل رمز BIN صحيحًا.' : 'Enter a valid BIN.');
      return;
    }
    setLoading(true);
    setError('');
    setMessage('');
    setConfirming(false);
    const releaseBackground = globalSyncBridge.suspendBackgroundSync();
    try {
      await globalSyncBridge.waitForIdle(120000);
      const verification = await authService.verifyCurrentAdminBin(bin);
      if (!verification.success) throw new Error(verification.error || 'BIN_VERIFICATION_FAILED');
      const [outbox, snapshots, overlays, history] = await Promise.all([
        localDb.listOutbox(), localDb.listMutationSnapshots(), localDb.listOverlays(), localDb.listHistory(),
      ]);
      const diagnosticJournal = getSyncDiagnosticJournal();
      const archiveId = (typeof crypto !== 'undefined' && 'randomUUID' in crypto)
        ? crypto.randomUUID()
        : 'sync-recovery-' + Date.now() + '-' + Math.random().toString(36).slice(2);
      const archive = await localDb.captureSyncEngineRecoveryArchive(archiveId, diagnosticJournal);
      await localDb.saveSyncEngineRecoveryArchive(archive);
      const verifiedArchive = await localDb.getSyncEngineRecoveryArchive(archiveId);
      if (!verifiedArchive || verifiedArchive.counts.outbox !== outbox.length ||
          verifiedArchive.counts.syncHistory !== history.length ||
          verifiedArchive.counts.mutationSnapshots !== snapshots.length ||
          verifiedArchive.counts.optimisticOverlays !== overlays.length ||
          verifiedArchive.counts.diagnosticJournal !== diagnosticJournal.length) {
        throw new Error('SYNC_RECOVERY_ARCHIVE_VERIFICATION_FAILED');
      }
      const [outboxAfter, historyAfter, snapshotsAfter, overlaysAfter] = await Promise.all([
        localDb.listOutbox(), localDb.listHistory(), localDb.listMutationSnapshots(), localDb.listOverlays(),
      ]);
      if (outboxAfter.length !== outbox.length || historyAfter.length !== history.length ||
          snapshotsAfter.length !== snapshots.length || overlaysAfter.length !== overlays.length) {
        throw new Error('SYNC_ENGINE_CHANGED_DURING_ARCHIVE');
      }
      await localDb.clearSyncEngineActiveStateAfterArchive(archiveId);
      globalSyncEngine.resetRuntimeDiagnosticsWhenIdle();
      clearSyncDiagnosticJournal();
      setBin('');
      setMessage(ar
        ? 'تم حفظ أرشيف استعادة محلي والتحقق منه، ثم تصفير قوائم المحرك وسجلاته. بقيت بيانات العمل ومؤشر التغييرات وجيل إعادة الضبط محفوظة. الأرشيف لا يعيد تشغيل الأوامر تلقائيًا.'
        : 'A local recovery archive was saved and verified, then active engine queues and history were cleared. Business data, change cursor, and reset generation were preserved. The archive will not replay commands automatically.');
      await inspect();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      releaseBackground();
      setLoading(false);
    }
  };

  const safeToClean = Boolean(snapshot && !blockedReason && !loading && /^\d{4,}$/.test(bin.trim()));

  return (
    <section className="space-y-4 rounded-2xl border border-gray-200 bg-white p-4 shadow-sm dark:border-[#24483f] dark:bg-[#102a24]" dir={ar ? 'rtl' : 'ltr'}>
      <div className="flex items-start gap-3">
        <div className="rounded-xl bg-emerald-50 p-2 text-emerald-700 dark:bg-[#193c31] dark:text-[#a9d4b2]">
          <RefreshCw className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-bold text-gray-900 dark:text-[#daf1de]">{ar ? 'تنظيف محرك المزامنة' : 'Sync engine cleanup'}</h2>
          <p className="mt-1 text-sm text-gray-600 dark:text-[#a8c5b5]">
            {ar ? 'يحفظ نسخة استعادة من جميع أوامر المحرك أولاً، ثم يصفر سجلاته النشطة بعد تحقق BIN.' : 'Archive all engine commands first, then clear active engine records after BIN verification.'}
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
            {ar ? 'سيُحفظ أرشيف محلي كامل للأوامر والسجلات واللقطات والتشخيص قبل تصفير المحرك. أدخل BIN الحساب الحالي للتأكيد.' : 'A complete local archive of commands, history, snapshots, and diagnostics will be saved before reset. Enter the current account BIN to confirm.'}
          </p>
          <div className="space-y-3">
          <input type="password" inputMode="numeric" autoComplete="off" value={bin} onChange={event => setBin(event.target.value)} placeholder={ar ? 'رمز BIN للحساب الحالي' : 'Current account BIN'} className="w-full rounded-xl border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 dark:border-[#31594d] dark:bg-[#102a24] dark:text-white" />
          <div className="flex flex-wrap gap-2">
            <Button onClick={runCleanup} disabled={!safeToClean}>{ar ? 'نعم، نظّف المحرك' : 'Yes, clean engine'}</Button>
            <Button variant="secondary" onClick={() => setConfirming(false)}>{ar ? 'إلغاء' : 'Cancel'}</Button>
          </div>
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
