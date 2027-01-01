import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, Loader2, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { localDb, type SyncEngineRecoveryArchive } from '../../infrastructure/localDb/localDb';
import { authService } from '../../services/auth/authService';
import { globalSyncBridge } from '../../infrastructure/sync/syncBridge';
import { globalSyncEngine } from '../pages/dayOrdersStore';
import { clearSyncDiagnosticJournal, getSyncDiagnosticJournal } from '../../infrastructure/sync/syncDiagnosticJournal';
import { createSyncRecoveryZip, downloadSyncRecoveryZip } from '../../infrastructure/sync/syncRecoveryZip';
import { useI18n } from '../../i18n/i18nContext';
import { Button } from '../ui/Button';

type CleanupSnapshot = {
  outbox: number;
  acceptedOutbox: number;
  unsafeOutbox: number;
  mutationSnapshots: number;
  overlays: number;
  history: number;
  customerRepairQueue: number;
  syncState: string;
};

export const SyncEngineCleanup: React.FC = () => {
  const { locale } = useI18n();
  const ar = locale === 'ar';
  const [snapshot, setSnapshot] = useState<CleanupSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [preparedArchive, setPreparedArchive] = useState<SyncEngineRecoveryArchive | null>(null);
  const [preparedZip, setPreparedZip] = useState<Blob | null>(null);
  const [downloadStarted, setDownloadStarted] = useState(false);
  const [downloadName, setDownloadName] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [bin, setBin] = useState('');
  const releaseBackgroundRef = useRef<(() => void) | null>(null);

  const releaseBackground = useCallback(() => {
    releaseBackgroundRef.current?.();
    releaseBackgroundRef.current = null;
  }, []);

  const inspect = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [outbox, snapshots, overlays, history, syncState, customerRepairQueue] = await Promise.all([
        localDb.listOutbox(),
        localDb.listMutationSnapshots(),
        localDb.listOverlays(),
        localDb.listHistory(),
        localDb.getSyncState('global'),
        localDb.list('customerRepairQueue'),
      ]);
      setSnapshot({
        outbox: outbox.length,
        acceptedOutbox: outbox.filter(item => item.status === 'accepted' && Boolean(item.serverProcessedAt)).length,
        unsafeOutbox: outbox.filter(item => item.status !== 'accepted' || !item.serverProcessedAt).length,
        mutationSnapshots: snapshots.length,
        overlays: overlays.length,
        history: history.length,
        customerRepairQueue: customerRepairQueue.length,
        syncState: String(syncState?.status || 'UNKNOWN'),
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSnapshot(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void inspect();
    return () => releaseBackground();
  }, [inspect, releaseBackground]);

  // This first-stage button must not require a BIN: the BIN field is only
  // displayed after entering the confirmation stage.
  const canStartCleanup = Boolean(snapshot && !loading && !preparedArchive);
  const canConfirmCleanup = Boolean(snapshot && !loading && /^\d{4,}$/.test(bin.trim()));

  const prepareBackup = async () => {
    if (!canConfirmCleanup) {
      setError(ar ? 'أدخل رمز BIN صحيحًا.' : 'Enter a valid BIN.');
      return;
    }
    setLoading(true);
    setError('');
    setMessage('');
    const release = globalSyncBridge.suspendBackgroundSync();
    releaseBackgroundRef.current = release;
    try {
      await globalSyncBridge.waitForIdle(120000);
      const verification = await authService.verifyCurrentAdminBin(bin);
      if (!verification.success) throw new Error(verification.error || 'BIN_VERIFICATION_FAILED');
      const archiveId = (typeof crypto !== 'undefined' && 'randomUUID' in crypto)
        ? crypto.randomUUID()
        : 'sync-recovery-' + Date.now() + '-' + Math.random().toString(36).slice(2);
      const diagnosticJournal = [
        ...getSyncDiagnosticJournal(),
        {
          recordedAt: new Date().toISOString(),
          event: {
            type: 'cleanup_pre_reset_runtime_snapshot',
            bridge: globalSyncBridge.getDiagnostics(),
            engine: globalSyncEngine.getDiagnostics(),
          },
        },
      ];
      const archive = await localDb.captureSyncEngineRecoveryArchive(archiveId, diagnosticJournal);
      const zip = createSyncRecoveryZip(archive);
      setPreparedArchive(archive);
      setPreparedZip(zip);
      setDownloadStarted(false);
      setDownloadName('');
      setBin('');
      setMessage(ar
        ? 'تم إنشاء ملف ZIP والتحقق من سلامته. اضغط تنزيل النسخة لحفظه في الجهاز، ثم تأكد من اكتمال الحفظ قبل متابعة التصفير.'
        : 'The ZIP has been generated and integrity-checked. Tap Download backup to save it to the device, then verify it is fully saved before continuing.');
    } catch (e) {
      releaseBackground();
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  const finishCleanup = async () => {
    if (!preparedArchive || !downloadStarted) {
      setError(ar ? 'نزّل نسخة ZIP وتأكد من حفظها أولاً.' : 'Download the ZIP and confirm it is saved first.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      await localDb.clearSyncEngineActiveStateAfterArchive(preparedArchive);
      globalSyncEngine.resetRuntimeDiagnosticsWhenIdle();
      globalSyncBridge.resetRuntimeStateWhenIdle();
      clearSyncDiagnosticJournal();
      setPreparedArchive(null);
      setPreparedZip(null);
      setDownloadStarted(false);
      setDownloadName('');
      setMessage(ar
        ? 'اكتمل التنظيف العميق: صُفّرت العمليات والسجلات التشغيلية بعد حفظ ZIP. بقيت بيانات العمل ومؤشرات متابعة الخادم محفوظة.'
        : 'Deep cleanup completed: active operations and engine records were reset after the ZIP backup. Business data and authoritative server checkpoints were preserved.');
      await inspect();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      releaseBackground();
      setLoading(false);
    }
  };

  const cancelPreparedCleanup = () => {
    setPreparedArchive(null);
    setPreparedZip(null);
    setDownloadStarted(false);
    setDownloadName('');
    setConfirming(false);
    releaseBackground();
    setMessage(ar ? 'أُلغي التصفير؛ لم تُحذف أي عملية.' : 'Reset cancelled; no operation was deleted.');
  };

  return (
    <section className="space-y-4 rounded-2xl border border-gray-200 bg-white p-4 shadow-sm dark:border-[#24483f] dark:bg-[#102a24]" dir={ar ? 'rtl' : 'ltr'}>
      <div className="flex items-start gap-3">
        <div className="rounded-xl bg-emerald-50 p-2 text-emerald-700 dark:bg-[#193c31] dark:text-[#a9d4b2]">
          <RefreshCw className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-bold text-gray-900 dark:text-[#daf1de]">{ar ? 'تنظيف محرك المزامنة' : 'Sync engine cleanup'}</h2>
          <p className="mt-1 text-sm text-gray-600 dark:text-[#a8c5b5]">
            {ar ? 'ينشئ ملف ZIP مستقلاً لكل العمليات والسجلات التشغيلية، ويتحقق منه قبل تصفير المحرك.' : 'Create a separate ZIP containing all operational engine records and verify it before reset.'}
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
            [ar ? 'طابور إصلاح العملاء' : 'Customer repair queue', snapshot.customerRepairQueue],
          ].map(([label, value]) => (
            <div key={String(label)} className="rounded-xl bg-gray-50 p-3 dark:bg-[#18352d]">
              <div className="text-xs text-gray-500 dark:text-[#a8c5b5]">{label}</div>
              <div className="mt-1 text-xl font-bold tabular-nums text-gray-900 dark:text-[#daf1de]">{value}</div>
            </div>
          ))}
        </div>
      )}

      <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-200">
        <div className="flex items-center gap-2 font-semibold"><ShieldAlert className="h-4 w-4" />{ar ? 'حدود التنظيف وحماية البيانات' : 'Cleanup scope and data protection'}</div>
        <p className="mt-1">
          {ar
            ? 'سيتم مسح كل أوامر Outbox بجميع حالاتها، والسجل واللقطات والطبقات التفاؤلية وطابور إصلاح العملاء والتشخيصات. الأوامر التي لم يؤكدها السيرفر لن تُرسل تلقائياً بعد التصفير؛ تفاصيلها محفوظة في ZIP للاسترجاع. لن تُحذف الطلبات أو العملاء أو الأرصدة أو الأيام، ولن يُصفّر مؤشر تغييرات الخادم أو جيل إعادة الضبط. إذا كانت مساحة الجهاز ممتلئة فلن يستطيع المتصفح حفظ ZIP؛ لا تتابع التصفير قبل التأكد من حفظه.'
            : 'All Outbox commands in every status, history, snapshots, overlays, customer repair work, and diagnostics will be cleared. Commands not confirmed by the server will not be resent automatically after reset; their details remain in the ZIP for recovery. Business records and authoritative server checkpoints are preserved. If device storage is full, the browser cannot save the ZIP; do not continue until the file is saved.'}
        </p>
      </div>

      {message && <p role="status" className="flex items-center gap-2 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200"><CheckCircle2 className="h-4 w-4" />{message}</p>}
      {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800 dark:bg-rose-950/30 dark:text-rose-200">{error}</p>}

      {preparedArchive ? (
        <div className="space-y-3 rounded-xl border border-emerald-200 p-3 dark:border-emerald-900/60">
          <p className="text-sm font-semibold text-gray-900 dark:text-[#daf1de]">
            {ar ? 'النسخة جاهزة: ' : 'Backup file: '}<span dir="ltr">{downloadName}</span>
          </p>
          <p className="text-sm text-gray-600 dark:text-[#a8c5b5]">
            {ar ? 'نزّل الملف أولاً من الزر أدناه. بعد التأكد من وجوده كاملاً في التنزيلات، فعّل متابعة التصفير.' : 'Download the file first. After verifying it is fully present in Downloads, continue with the reset.'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => {
              if (!preparedZip || !preparedArchive) return;
              try {
                setDownloadName(downloadSyncRecoveryZip(preparedZip, preparedArchive.createdAt));
                setDownloadStarted(true);
                setMessage(ar ? 'بدأ تنزيل ZIP. تأكد من اكتمال حفظه قبل متابعة التصفير.' : 'ZIP download started. Verify it is fully saved before continuing.');
                setError('');
              } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
              }
            }} disabled={loading || !preparedZip}>
              <Download className="h-4 w-4" />{ar ? 'تنزيل نسخة ZIP' : 'Download ZIP backup'}
            </Button>
            <Button onClick={finishCleanup} disabled={loading || !downloadStarted}>
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
              {ar ? 'تم حفظ ZIP — أكمل التصفير' : 'ZIP saved — complete reset'}
            </Button>
            <Button variant="secondary" onClick={cancelPreparedCleanup} disabled={loading}>
              {ar ? 'إلغاء دون مسح' : 'Cancel without clearing'}
            </Button>
          </div>
          {downloadName && <p className="text-xs text-gray-500 dark:text-[#a8c5b5]" dir="ltr">{downloadName}</p>}
        </div>
      ) : confirming ? (
        <div className="space-y-3 rounded-xl border border-rose-200 p-3 dark:border-rose-900/60">
          <p className="text-sm font-semibold text-gray-900 dark:text-[#daf1de]">
            {ar ? 'أدخل BIN للحساب الحالي. سيُحفظ ZIP أولاً، ولن يبدأ المسح إلا بعد تأكيد حفظ الملف.' : 'Enter the current account BIN. The ZIP is saved first; reset only starts after you confirm the file is saved.'}
          </p>
          <input type="password" inputMode="numeric" autoComplete="off" value={bin} onChange={event => setBin(event.target.value)} placeholder={ar ? 'رمز BIN للحساب الحالي' : 'Current account BIN'} className="w-full rounded-xl border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 dark:border-[#31594d] dark:bg-[#102a24] dark:text-white" />
          <div className="flex flex-wrap gap-2">
            <Button onClick={prepareBackup} disabled={!canConfirmCleanup}>
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
              {ar ? 'إنشاء نسخة ZIP' : 'Create ZIP backup'}
            </Button>
            <Button variant="secondary" onClick={() => { setConfirming(false); setBin(''); }} disabled={loading}>
              {ar ? 'إلغاء' : 'Cancel'}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => void inspect()} disabled={loading} variant="secondary">
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {ar ? 'فحص الحالة' : 'Refresh inspection'}
          </Button>
          <Button onClick={() => setConfirming(true)} disabled={!canStartCleanup}>
            <Trash2 className="h-4 w-4" />{ar ? 'تنظيف محرك المزامنة' : 'Clean sync engine'}
          </Button>
        </div>
      )}
    </section>
  );
};
