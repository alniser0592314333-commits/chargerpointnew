import React, { useMemo } from 'react';
import { AlertTriangle, CheckCircle2, Lock, RefreshCw, ShieldAlert } from 'lucide-react';
import { OutboxRecord, SyncHistoryRecord } from '../../infrastructure/localDb/localDb';
import { isRetryableOutboxError } from '../../infrastructure/sync/syncEngine';
import { isBinRequiredOutboxCommand, isPaymentProofRequiredOutboxCommand, isPaymentOutboxCommandType } from '../../infrastructure/sync/binAuthorization';
import { isPaymentReconciliationCandidate } from '../../infrastructure/sync/syncRecovery';
import { Button } from '../ui/Button';

export interface SyncRepairSummary {
  unassigned: OutboxRecord[];
  reconciliationRequired: OutboxRecord[];
  transportRoots: OutboxRecord[];
  blocked: OutboxRecord[];
  missingDay: OutboxRecord[];
  binRequired: OutboxRecord[];
  conflicts: OutboxRecord[];
  permanent: OutboxRecord[];
}

export function buildSyncRepairSummary(records: OutboxRecord[], adminId: string, historyRecords: SyncHistoryRecord[] = []): SyncRepairSummary {
  const unassigned = records.filter(item => !String(item.actorAdminId || '').trim());
  const owned = records.filter(item => Boolean(adminId) && item.actorAdminId === adminId);
  const historyByCommand = new Map(historyRecords.map(history => [history.commandId, history]));
  const reconciliationRequired = owned.filter(item => item.status === 'PENDING_RECONCILIATION');
  const paymentProofRequired = owned.filter(item =>
    isPaymentReconciliationCandidate(item, historyByCommand.get(item.commandId)?.attemptCount) &&
    !/^PAYMENT_ABSENCE_VERIFIED:/i.test(String(item.lastError || ''))
  );
  const missingDay = owned.filter(item => {
    if (item.status === 'accepted' || item.status === 'syncing') return false;
    const error = String(item.lastError || '');
    const payload = (item.payload || {}) as Record<string, unknown>;
    const dayId = String(payload.dayId || payload.day_id || payload.businessDayId || payload.business_day_id || '');
    return error === 'MISSING_BUSINESS_DAY' || error.startsWith('MISSING_BUSINESS_DAY:') ||
      (item.commandType === 'CREATE_ORDER' && (
        /business day not found or closed|orders_day_id_fkey|missing business day/i.test(error) ||
        (item.status === 'blocked' && Boolean(dayId) && error.includes(dayId) && /waiting for dependencies/i.test(error))
      ));
  });
  const binRequired = owned.filter(item =>
    item.status !== 'accepted' && item.status !== 'syncing' &&
    !paymentProofRequired.includes(item) &&
    !isPaymentProofRequiredOutboxCommand(item, historyByCommand.get(item.commandId)?.attemptCount) &&
    isBinRequiredOutboxCommand(item)
  );
  const conflicts = owned.filter(item =>
    paymentProofRequired.includes(item) ||
    isPaymentProofRequiredOutboxCommand(item, historyByCommand.get(item.commandId)?.attemptCount) ||
    item.status === 'conflict' ||
    /^CONFLICT\s*:/i.test(String(item.lastError || '')) ||
    /IDEMPOTENCY_CONFLICT|Idempotency Conflict|VERSION_CONFLICT/i.test(String(item.lastError || ''))
  );
  const transportRoots = owned.filter(item =>
    item.status === 'rejected' && isRetryableOutboxError(item.lastError) &&
    !missingDay.includes(item) && !binRequired.includes(item) && !conflicts.includes(item)
  );
  const blocked = owned.filter(item => item.status === 'blocked' &&
    !missingDay.includes(item) && !binRequired.includes(item) && !conflicts.includes(item));
  const permanent = owned.filter(item =>
    item.status === 'rejected' && !transportRoots.includes(item) &&
    !missingDay.includes(item) && !binRequired.includes(item) && !conflicts.includes(item)
  );
  return { unassigned, reconciliationRequired, transportRoots, blocked, missingDay, binRequired, conflicts, permanent };
}

interface Props {
  records: OutboxRecord[];
  historyRecords: SyncHistoryRecord[];
  adminId: string;
  locale: string;
  online: boolean;
  busy: boolean;
  onRepairAll: () => void;
  onRecoverDay: (dayId: string) => void;
  onAuthorizeBin: (commandIds: string[]) => void;
  onExportDiagnostics: () => void;
}

export const SyncRepairPanel: React.FC<Props> = ({
  records, historyRecords, adminId, locale, online, busy, onRepairAll, onRecoverDay, onAuthorizeBin, onExportDiagnostics,
}) => {
  const ar = locale === 'ar';
  const summary = useMemo(() => buildSyncRepairSummary(records, adminId, historyRecords), [records, adminId, historyRecords]);
  const historyByCommand = useMemo(
    () => new Map<string, SyncHistoryRecord>(historyRecords.map(item => [item.commandId, item] as const)),
    [historyRecords]
  );
  const missingDayGroups = useMemo(() => {
    const groups = new Map<string, OutboxRecord[]>();
    for (const item of summary.missingDay) {
      const payload = (item.payload || {}) as Record<string, unknown>;
      const dayId = String(payload.dayId || payload.day_id || payload.businessDayId || payload.business_day_id || '');
      if (dayId) groups.set(dayId, [...(groups.get(dayId) || []), item]);
    }
    return Array.from(groups.entries()).map(([dayId, items]) => ({ dayId, items }));
  }, [summary.missingDay]);
  const total = summary.unassigned.length + summary.reconciliationRequired.length + summary.transportRoots.length + summary.blocked.length + summary.missingDay.length +
    summary.binRequired.length + summary.conflicts.length + summary.permanent.length;
  const repairableTotal = total - summary.reconciliationRequired.length - summary.unassigned.length;
  const errorText = (item: OutboxRecord) => {
    const history = historyByCommand.get(item.commandId);
    const payload = (item.payload || {}) as Record<string, unknown>;
    const hasBusinessDayId = Boolean(
      payload.dayId || payload.day_id || payload.businessDayId || payload.business_day_id
    );
    if (item.commandType === 'CREATE_ORDER' && !hasBusinessDayId &&
      /MISSING_BUSINESS_DAY|business day not found or closed|orders_day_id_fkey|missing business day/i.test(String(item.lastError || ''))) {
      return ar
        ? 'الطلب يشير إلى يوم عمل مفقود، لكن معرّف اليوم غير موجود في بيانات العملية. أوقفنا الإصلاح التلقائي حتى لا نربطه بيوم خاطئ.'
        : 'The order reports a missing business day, but its payload has no business-day ID. Automatic recovery is stopped to avoid attaching it to the wrong day.';
    }
    const paymentProofError = String(item.lastError || history?.errorMessage || '');
    if (/PAYMENT_PROOF_REQUIRED:.*PROCESSED_COMMAND_WITHOUT_PAYMENT/i.test(paymentProofError)) {
      return ar
        ? 'الخادم لديه سجل يؤكد أن أمر الدفعة عولج سابقاً، لكن سجل الدفعة المقابل غير موجود. أوقفنا إعادة الإرسال لأن تكرار الدفعة قد يسبب خللاً مالياً؛ الحالة تحتاج مطابقة مالية على الخادم.'
        : 'The server has an idempotency record showing this payment command was processed, but its payment row is missing. Replay is blocked because it could duplicate a financial operation; this requires server-side financial reconciliation.';
    }
    if (/PAYMENT_PROOF_REQUIRED:.*PAYMENT_REMOVED_WITH_DELETED_CUSTOMER/i.test(paymentProofError)) {
      return ar
        ? 'سجل الخادم يثبت أن الدفعة كانت موجودة ثم حُذفت ضمن حذف العميل. أبقينا أمر منع التكرار محفوظاً، ولن نعيد إنشاء الدفعة أو قيدها المالي لعميل محذوف.'
        : 'Server history confirms this payment existed and was later removed with its customer. The idempotency record is preserved; the payment and ledger entry will not be recreated for a deleted customer.';
    }
    const paymentProofPending = isPaymentOutboxCommandType(item.commandType) &&
      isPaymentReconciliationCandidate(item, history?.attemptCount) &&
      !/^PAYMENT_ABSENCE_VERIFIED:/i.test(String(item.lastError || ''));
    if (paymentProofPending && !item.lastError && !history?.errorMessage && !history?.errorDetails) {
      return ar
        ? 'سجل محاولة الدفعة غير متوفر أو سبق تعثر إرسالها. يجب التحقق من الخادم قبل طلب BIN أو إعادة الإرسال.'
        : 'Payment attempt history is missing or the send may have been interrupted. Server proof is required before BIN authorization or retry.';
    }
    return String(item.lastError || history?.errorMessage || history?.errorDetails || history?.errorClass || (ar ? 'سبب الخطأ غير مسجل' : 'No error details recorded'));
  };
  const statusText = (status: OutboxRecord['status']) => {
    const labels: Record<string, { ar: string; en: string }> = {
      pending: { ar: 'بانتظار المزامنة', en: 'Pending' },
      READY: { ar: 'جاهزة للإرسال', en: 'Ready to send' },
      PENDING_RECONCILIATION: { ar: 'بانتظار مطابقة البيانات', en: 'Pending reconciliation' },
      syncing: { ar: 'قيد المزامنة', en: 'Syncing' },
      blocked: { ar: 'محجوبة بانتظار الاعتماديات', en: 'Blocked by dependencies' },
      rejected: { ar: 'مرفوضة / فشلت', en: 'Rejected / failed' },
      conflict: { ar: 'تعارض يحتاج مراجعة', en: 'Conflict needs review' },
      accepted: { ar: 'مقبولة على الخادم', en: 'Accepted by server' },
    };
    return labels[String(status)]?.[ar ? 'ar' : 'en'] || String(status);
  };
  const renderCommandList = (items: OutboxRecord[]) => (
    <div className="max-h-32 overflow-auto space-y-1">
      {items.map(item => {
        const history = historyByCommand.get(item.commandId);
        return (
          <div key={item.commandId} className="text-[10px] text-gray-500 dark:text-gray-400 border-t border-gray-100 dark:border-[#24483f] pt-1">
            <div className="font-semibold" dir="ltr">{item.commandType} · {item.commandId}</div>
            <div dir="auto">{ar ? 'الحالة: ' : 'Status: '}{statusText(item.status)}</div>
            <div dir="auto">{errorText(item)}</div>
            {history?.errorHint && (
              <div className="text-gray-600 dark:text-gray-300" dir="auto">{history.errorHint}</div>
            )}
          </div>
        );
      })}
    </div>
  );

  if (!total) {
    return (
      <section className="border-y border-emerald-200 dark:border-emerald-900 py-4 flex items-start gap-3">
        <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
        <div>
          <h4 className="text-sm font-bold text-gray-900 dark:text-[#daf1de]">{ar ? 'لا توجد أخطاء مزامنة تحتاج إصلاحاً' : 'No sync errors need repair'}</h4>
          <p className="text-xs text-gray-600 dark:text-[#a8c5b5] mt-1">{ar ? 'تم فحص طابور الحساب الحالي فقط.' : 'Only the active account queue was inspected.'}</p>
        </div>
      </section>
    );
  }

  return (
    <section className="border-y border-gray-200 dark:border-[#24483f] py-4 space-y-3">
      <div className="flex items-start gap-3">
        <ShieldAlert className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
        <div className="min-w-0 flex-1">
          <h4 className="text-sm font-bold text-gray-900 dark:text-[#daf1de]">{ar ? 'إصلاح أخطاء المزامنة' : 'Sync Error Repair'}</h4>
          <p className="text-xs text-gray-600 dark:text-[#a8c5b5] mt-1">
            {ar ? 'التشخيص مرتبط بالحساب الحالي. نعالج الأوامر الأصلية أولاً، ثم يعيد محرك الاعتماديات تقييم العمليات التابعة.' : 'Diagnosis is scoped to the active account. Root commands are handled first, then the dependency scheduler re-evaluates descendants.'}
          </p>
        </div>
      </div>

      {summary.unassigned.length > 0 && (
        <div className="space-y-1 border-y border-rose-300 dark:border-rose-900 py-3">
          <div className="flex items-start gap-2 text-xs text-rose-800 dark:text-rose-300">
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span>{ar
              ? summary.unassigned.length + ' أوامر قديمة بلا حساب مالك مسجل. لن نرسلها تحت أي حساب؛ تحتاج مراجعة وتحديد صاحبها أولاً.'
              : summary.unassigned.length + ' commands have no recorded owner account. They will never be sent under another account and require manual ownership review.'}</span>
          </div>
          {renderCommandList(summary.unassigned)}
          <div className="flex justify-end">
            <Button type="button" size="sm" variant="outline" onClick={onExportDiagnostics}>
              {ar ? 'تصدير الأوامر بلا مالك' : 'Export unassigned commands'}
            </Button>
          </div>
        </div>
      )}

      {summary.reconciliationRequired.length > 0 && (
        <div className="space-y-1 border-y border-amber-300 dark:border-amber-800 py-3">
          <div className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-300">
            <Lock className="w-4 h-4 shrink-0" />
            <span>{ar
              ? summary.reconciliationRequired.length + ' عملية محفوظة بانتظار تأكيد جيل الخادم ومطابقة نسخ السجلات المحلية. لن يعيد المحرك إرسالها عشوائياً؛ يحرر فقط ما يجتاز التحقق، وتبقى العمليات المتعارضة محجوبة. إذا كانت إعادة ضبط سحابي مقصودة، يلزم أولاً إجراء Local → Online reconciliation الصريح.'
              : summary.reconciliationRequired.length + ' commands are held until the server reset generation is confirmed and local aggregate versions are checked. The engine releases only commands that pass validation; conflicts remain held. If an intentional cloud reset is pending, an explicit Local → Online reconciliation must happen first.'}</span>
          </div>
          {renderCommandList(summary.reconciliationRequired)}
        </div>
      )}

      {repairableTotal > 0 && (
        <div className="flex justify-end">
          <Button type="button" size="sm" onClick={onRepairAll} disabled={!online || busy}>
            <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
            {ar ? 'ابدأ الإصلاح الآمن ومزامنة الطابور' : 'Run safe repair and synchronize queue'}
          </Button>
        </div>
      )}

      {summary.transportRoots.length > 0 && (
        <div className="rounded-lg border border-amber-300 dark:border-amber-800 p-3 space-y-2">
          <div className="flex items-center gap-2 text-sm font-bold text-gray-900 dark:text-[#daf1de]">
            <AlertTriangle className="w-4 h-4 text-amber-600" />
            {ar ? 'أخطاء مؤقتة قابلة للاستعادة' : 'Retryable transient failures'} ({summary.transportRoots.length})
          </div>
          <p className="text-xs text-gray-700 dark:text-[#c1d5c8]">
            {ar
              ? 'السبب المسجل يشير إلى فشل نقل مثل Load failed أو انقطاع الشبكة. السجل وحده لا يثبت هل الخادم نفّذ الأمر؛ لذلك تتم إعادة المحاولة بنفس Command ID والبيانات الأصلية، وتُستخدم حماية منع التكرار في الخادم.'
              : 'The recorded cause indicates a transport failure such as Load failed or a network interruption. The local log cannot prove whether the server committed it, so the exact original command ID and payload are retried through server idempotency protection.'}
          </p>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {ar ? 'العمليات التابعة المحجوبة حالياً: ' : 'Currently blocked descendants: '}{summary.blocked.length}. {ar ? 'سيعيد محرك المزامنة فحص اعتمادياتها بعد معالجة الأوامر الأصلية.' : 'The sync scheduler will re-check their dependencies after the root commands are handled.'}
          </p>
          <div className="text-[11px] text-gray-500 dark:text-gray-400">{ar ? 'لا يتم تغيير مبالغ الطلبات أو إنشاء دفعات جديدة من شاشة الإصلاح.' : 'The repair screen does not change order amounts or create new payments.'}</div>
          {renderCommandList(summary.transportRoots)}
        </div>
      )}

      {summary.missingDay.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-300">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{ar ? summary.missingDay.length + ' عملية مرتبطة بيوم عمل تحتاج مطابقة اليوم الأصلي مع الخادم؛ لا يجوز إنشاء يوم بديل أو إعادة إرسالها قبل التحقق.' : summary.missingDay.length + ' commands reference a business day that must be verified on the server before retrying or creating any replacement.'}</span>
          </div>
          {renderCommandList(summary.missingDay)}
          {missingDayGroups.map(group => (
            <div key={group.dayId} className="flex items-center justify-between gap-2">
              <span className="text-[10px] text-gray-500 truncate" dir="ltr">{group.dayId} · {group.items.length}</span>
              <Button type="button" size="sm" variant="outline" onClick={() => onRecoverDay(group.dayId)} disabled={!online || busy}>
                {ar ? 'فحص واستعادة اليوم' : 'Verify & recover day'}
              </Button>
            </div>
          ))}
          {missingDayGroups.length === 0 && (
            <div className="flex justify-end">
              <Button type="button" size="sm" variant="outline" onClick={onExportDiagnostics}>
                {ar ? 'تصدير تفاصيل اليوم المفقود' : 'Export missing-day diagnostics'}
              </Button>
            </div>
          )}
        </div>
      )}
      {summary.binRequired.length > 0 && (
        <div className="space-y-1">
          <div className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-300">
            <Lock className="w-4 h-4 shrink-0" />
            <span>{ar ? summary.binRequired.length + ' عملية تحتاج تحقق BIN قبل الإرسال. لن يعيدها الإصلاح التلقائي.' : summary.binRequired.length + ' commands require BIN authorization and are excluded from automatic retry.'}</span>
          </div>
          {renderCommandList(summary.binRequired)}
          <div className="flex justify-end">
            <Button type="button" size="sm" variant="outline" onClick={() => onAuthorizeBin(summary.binRequired.map(item => item.commandId))} disabled={!online || busy}>
              {ar ? 'إدخال BIN للعمليات المحددة' : 'Authorize with BIN'}
            </Button>
          </div>
        </div>
      )}
      {summary.conflicts.length > 0 && (
        <div className="space-y-1">
          <div className="flex items-start gap-2 text-xs text-rose-700 dark:text-rose-300">
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span>{ar ? summary.conflicts.length + ' تعارضات أو مفاتيح Idempotency؛ لن نعيد إرسالها عشوائياً. تعارضات الدفع تُفحص عبر الخادم وتُسوّى محلياً فقط إذا ثبت وجود الدفعة وقيدها مرة واحدة.' : summary.conflicts.length + ' idempotency or version conflicts are never replayed blindly. Payment conflicts are checked against server payment and exactly-once ledger evidence before local reconciliation.'}</span>
          </div>
          {renderCommandList(summary.conflicts)}
          {summary.conflicts.some(item => !isPaymentOutboxCommandType(item.commandType)) && (
            <div className="flex justify-end">
              <Button type="button" size="sm" variant="outline" onClick={onExportDiagnostics}>
                {ar ? 'تصدير التعارضات للمراجعة' : 'Export conflicts for review'}
              </Button>
            </div>
          )}
        </div>
      )}
      {summary.permanent.length > 0 && (
        <div className="space-y-1">
          <div className="text-xs text-rose-700 dark:text-rose-300">
            {ar ? summary.permanent.length + ' أخطاء دائمة أو غير معروفة. لن تُعاد تلقائياً؛ راجع التفاصيل وصدّر التشخيص قبل أي تغيير.' : summary.permanent.length + ' permanent or unknown failures. They will not be replayed automatically; review details and export diagnostics before changing them.'}
          </div>
          {renderCommandList(summary.permanent)}
          <div className="flex justify-end">
            <Button type="button" size="sm" variant="outline" onClick={onExportDiagnostics}>
              {ar ? 'تصدير تفاصيل الأخطاء' : 'Export error diagnostics'}
            </Button>
          </div>
        </div>
      )}
      {summary.blocked.length > 0 && summary.transportRoots.length === 0 && (
        <div className="space-y-1">
          <div className="text-xs text-gray-600 dark:text-gray-300">
            {ar ? summary.blocked.length + ' عملية محجوبة بسبب اعتمادياتها. لا يوجد أمر أصل قابل للإصلاح التلقائي حالياً.' : summary.blocked.length + ' commands are blocked by dependencies, with no currently eligible root transport failure.'}
          </div>
          {renderCommandList(summary.blocked)}
          <div className="flex justify-end">
            <Button type="button" size="sm" variant="outline" onClick={onExportDiagnostics}>
              {ar ? 'تصدير سلسلة الاعتماديات' : 'Export dependency chain'}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
};
