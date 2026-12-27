import React, { useMemo } from 'react';
import { AlertTriangle, CheckCircle2, Lock, RefreshCw, ShieldAlert } from 'lucide-react';
import { OutboxRecord } from '../../infrastructure/localDb/localDb';
import { isSafeTransportRetryError } from '../../infrastructure/sync/syncEngine';
import { isBinRequiredOutboxCommand } from '../../infrastructure/sync/binAuthorization';
import { Button } from '../ui/Button';

export interface SyncRepairSummary {
  transportRoots: OutboxRecord[];
  blocked: OutboxRecord[];
  missingDay: OutboxRecord[];
  binRequired: OutboxRecord[];
  conflicts: OutboxRecord[];
  permanent: OutboxRecord[];
}

export function buildSyncRepairSummary(records: OutboxRecord[], adminId: string): SyncRepairSummary {
  const owned = records.filter(item => Boolean(adminId) && item.actorAdminId === adminId);
  const missingDay = owned.filter(item => {
    const error = String(item.lastError || '');
    return error === 'MISSING_BUSINESS_DAY' || error.startsWith('MISSING_BUSINESS_DAY:') ||
      (item.commandType === 'CREATE_ORDER' && /business day not found or closed|orders_day_id_fkey|missing business day/i.test(error));
  });
  const binRequired = owned.filter(isBinRequiredOutboxCommand);
  const conflicts = owned.filter(item =>
    item.status === 'conflict' || /IDEMPOTENCY_CONFLICT|Idempotency Conflict|VERSION_CONFLICT/i.test(String(item.lastError || ''))
  );
  const transportRoots = owned.filter(item =>
    item.status === 'rejected' && isSafeTransportRetryError(item.lastError) &&
    !missingDay.includes(item) && !binRequired.includes(item) && !conflicts.includes(item)
  );
  const blocked = owned.filter(item => item.status === 'blocked' &&
    !missingDay.includes(item) && !binRequired.includes(item));
  const permanent = owned.filter(item =>
    item.status === 'rejected' && !transportRoots.includes(item) &&
    !missingDay.includes(item) && !binRequired.includes(item) && !conflicts.includes(item)
  );
  return { transportRoots, blocked, missingDay, binRequired, conflicts, permanent };
}

interface Props {
  records: OutboxRecord[];
  adminId: string;
  online: boolean;
  busy: boolean;
  onRepairTransport: () => void;
}

export const SyncRepairPanel: React.FC<Props> = ({ records, adminId, online, busy, onRepairTransport }) => {
  const summary = useMemo(() => buildSyncRepairSummary(records, adminId), [records, adminId]);
  const hasIssues = summary.transportRoots.length + summary.blocked.length + summary.missingDay.length +
    summary.binRequired.length + summary.conflicts.length + summary.permanent.length > 0;

  if (!hasIssues) {
    return (
      <section className="border-y border-emerald-200 dark:border-emerald-900 py-4 flex items-start gap-3">
        <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
        <div>
          <h4 className="text-sm font-bold text-gray-900 dark:text-[#daf1de]">لا توجد أخطاء مزامنة تحتاج إصلاحاً</h4>
          <p className="text-xs text-gray-600 dark:text-[#a8c5b5] mt-1">تم فحص طابور الحساب الحالي فقط.</p>
        </div>
      </section>
    );
  }

  return (
    <section className="border-y border-gray-200 dark:border-[#24483f] py-4 space-y-3">
      <div className="flex items-start gap-3">
        <ShieldAlert className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
        <div className="min-w-0 flex-1">
          <h4 className="text-sm font-bold text-gray-900 dark:text-[#daf1de]">إصلاح أخطاء المزامنة</h4>
          <p className="text-xs text-gray-600 dark:text-[#a8c5b5] mt-1">
            تشخيص حسب الحساب الحالي. نعالج الأوامر الأصلية أولاً، ثم يعيد محرك الاعتماديات تقييم العمليات التابعة.
          </p>
        </div>
      </div>

      {summary.transportRoots.length > 0 && (
        <div className="rounded-lg border border-amber-300 dark:border-amber-800 p-3 space-y-2">
          <div className="flex items-center gap-2 text-sm font-bold text-gray-900 dark:text-[#daf1de]">
            <AlertTriangle className="w-4 h-4 text-amber-600" />
            أخطاء اتصال قابلة للاستعادة ({summary.transportRoots.length})
          </div>
          <p className="text-xs text-gray-700 dark:text-[#c1d5c8]">
            السبب المسجل يشير إلى فشل نقل مثل Load failed أو انقطاع الشبكة. لا يثبت السجل وحده هل الخادم نفّذ الأمر؛ لذلك تتم إعادة المحاولة بنفس Command ID والبيانات الأصلية، وتُستخدم حماية منع التكرار في الخادم.
          </p>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            العمليات التابعة المحجوبة حالياً: {summary.blocked.length}. سيعيد محرك المزامنة فحص اعتمادياتها بعد معالجة الأوامر الأصلية.
          </p>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-gray-500 dark:text-gray-400">لا يتم تغيير مبالغ الطلبات أو إنشاء دفعات جديدة من شاشة الإصلاح.</span>
            <Button type="button" size="sm" onClick={onRepairTransport} disabled={!online || busy}>
              <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
              إصلاح أخطاء الاتصال وتحرير التوابع
            </Button>
          </div>
          <div className="max-h-28 overflow-auto space-y-1">
            {summary.transportRoots.slice(0, 8).map(item => (
              <div key={item.commandId} className="text-[10px] text-gray-500 dark:text-gray-400 truncate" dir="ltr">
                {item.commandType} · {item.commandId} · {item.lastError || 'Transport failure'}
              </div>
            ))}
            {summary.transportRoots.length > 8 && <p className="text-[10px] text-gray-500">و{summary.transportRoots.length - 8} عمليات أخرى.</p>}
          </div>
        </div>
      )}

      {summary.missingDay.length > 0 && (
        <div className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-300">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{summary.missingDay.length} عملية مرتبطة بيوم عمل تحتاج مطابقة اليوم الأصلي مع الخادم؛ لا يجوز إنشاء يوم بديل أو إعادة إرسالها قبل التحقق.</span>
        </div>
      )}
      {summary.binRequired.length > 0 && (
        <div className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-300">
          <Lock className="w-4 h-4 shrink-0" />
          <span>{summary.binRequired.length} عملية تحتاج تحقق BIN قبل الإرسال. لن يعيدها الإصلاح التلقائي.</span>
        </div>
      )}
      {summary.conflicts.length > 0 && (
        <div className="flex items-start gap-2 text-xs text-rose-700 dark:text-rose-300">
          <ShieldAlert className="w-4 h-4 shrink-0" />
          <span>{summary.conflicts.length} تعارضات أو مفاتيح Idempotency؛ متوقفة عن إعادة الإرسال حتى تتم مطابقة نتيجة الخادم.</span>
        </div>
      )}
      {summary.permanent.length > 0 && (
        <div className="text-xs text-rose-700 dark:text-rose-300">
          {summary.permanent.length} أخطاء دائمة أو غير معروفة. لن تُعاد تلقائياً؛ يلزم تشخيص السبب المحدد قبل أي تعديل.
        </div>
      )}
      {summary.blocked.length > 0 && summary.transportRoots.length === 0 && (
        <div className="text-xs text-gray-600 dark:text-gray-300">
          {summary.blocked.length} عملية محجوبة بسبب اعتمادياتها. لا يوجد أمر أصل قابل للإصلاح تلقائياً حالياً؛ يجب معالجة سبب الاعتمادية أولاً.
        </div>
      )}
    </section>
  );
};
