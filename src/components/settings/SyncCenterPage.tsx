import React, { useEffect, useState } from 'react';
import { Activity, ChevronLeft, ChevronRight, RefreshCw, ShieldCheck } from 'lucide-react';
import { useI18n } from '../../i18n/i18nContext';
import { SyncCenter } from './SyncCenter';
import { SyncErrorRepairPage } from './SyncErrorRepairPage';
import { SyncEngineCleanup } from './SyncEngineCleanup';

type SyncSection = 'status' | 'cleanup';

interface SyncCenterPageProps {
  initialSection?: SyncSection;
  canManageRepair?: boolean;
  onOpenDay?: (serverDayId: string, originalDayId: string) => void;
  mode?: 'management' | 'repair';
  selectedDayId?: string;
  onSelectDay?: (dayId: string) => void;
  onBack?: () => void;
  view?: 'management' | 'queue' | 'diagnostics';
  onNavigate?: (path: string) => void;
}

export const SyncCenterPage: React.FC<SyncCenterPageProps> = ({
  initialSection = 'status',
  canManageRepair = false,
  onOpenDay = () => undefined,
  mode = 'management',
  selectedDayId,
  onSelectDay,
  onBack,
  view = 'management',
  onNavigate,
}) => {
  const { locale } = useI18n();
  const ar = locale === 'ar';
  const [section, setSection] = useState<SyncSection>(initialSection === 'cleanup' ? 'cleanup' : 'status');

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  return (
    <div className="mx-auto w-full max-w-5xl space-y-5">
      <header className="border-b border-gray-200/80 dark:border-[#24483f]/80 pb-4">
        <div className="flex items-center gap-2">
          {mode === 'repair' && onBack && <button type="button" onClick={onBack} className="rounded-lg p-1 text-gray-500 hover:bg-gray-100 dark:text-[#a8c5b5] dark:hover:bg-[#0c312b]" aria-label={ar ? 'رجوع' : 'Back'}><span className="sr-only">{ar ? 'رجوع' : 'Back'}</span>{ar ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}</button>}
          <h1 className="text-xl font-bold text-gray-900 dark:text-[#daf1de]">
            {mode === 'repair' ? (ar ? 'صيانة أخطاء المزامنة' : 'Sync error maintenance') : view === 'queue' ? (ar ? 'طابور المزامنة' : 'Sync queue') : view === 'diagnostics' ? (ar ? 'تشخيصات المطورين' : 'Developer diagnostics') : (ar ? 'إدارة المزامنة' : 'Sync management')}
          </h1>
        </div>
      </header>

      {mode === 'management' && <nav aria-label={ar ? 'أقسام إدارة المزامنة' : 'Sync management sections'} className="flex items-center gap-1 border-b border-gray-200/70 dark:border-[#24483f]/70">
        <button
          type="button"
          onClick={() => setSection('status')}
          aria-current={section === 'status' ? 'page' : undefined}
          className={'inline-flex items-center gap-2 border-b-2 px-3 py-3 text-sm font-medium transition-colors ' + (section === 'status' ? 'border-emerald-600 text-emerald-800 dark:border-[#8eb698] dark:text-[#daf1de]' : 'border-transparent text-gray-500 hover:text-gray-800 dark:text-[#8eb698] dark:hover:text-[#daf1de]')}
        >
          <Activity className="h-4 w-4" />
          {ar ? 'حالة المزامنة' : 'Sync status'}
        </button>
        {canManageRepair && (
          <button
            type="button"
            onClick={() => setSection('cleanup')}
            aria-current={section === 'cleanup' ? 'page' : undefined}
            className={'inline-flex items-center gap-2 border-b-2 px-3 py-3 text-sm font-medium transition-colors ' + (section === 'cleanup' ? 'border-emerald-600 text-emerald-800 dark:border-[#8eb698] dark:text-[#daf1de]' : 'border-transparent text-gray-500 hover:text-gray-800 dark:text-[#8eb698] dark:hover:text-[#daf1de]')}
          >
            <RefreshCw className="h-4 w-4" />
            {ar ? 'تنظيف المحرك' : 'Engine cleanup'}
          </button>
        )}
      </nav>}

      {mode === 'repair' ? (
        <SyncErrorRepairPage onOpenDay={onOpenDay} selectedDayId={selectedDayId} onSelectDay={onSelectDay} />
      ) : section === 'status' ? (
        <SyncCenter view={view} onNavigate={onNavigate} />
      ) : canManageRepair ? (
        <SyncEngineCleanup />
      ) : (
        <div className="py-10 text-center text-sm text-gray-500 dark:text-[#a8c5b5]">
          <ShieldCheck className="mx-auto mb-2 h-6 w-6" />
          {ar ? 'ليس لديك صلاحية الوصول إلى أدوات صيانة المزامنة.' : 'You do not have permission to access sync maintenance tools.'}
        </div>
      )}
    </div>
  );
};
