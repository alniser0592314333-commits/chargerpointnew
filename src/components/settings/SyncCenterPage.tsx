import React from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useI18n } from '../../i18n/i18nContext';
import { SyncCenter } from './SyncCenter';
import { SyncErrorRepairPage } from './SyncErrorRepairPage';
import { SyncEngineCleanup } from './SyncEngineCleanup';

interface SyncCenterPageProps {
  canManageRepair?: boolean;
  onOpenDay?: (serverDayId: string, originalDayId: string) => void;
  mode?: 'management' | 'repair';
  selectedDayId?: string;
  onSelectDay?: (dayId: string) => void;
  onBack?: () => void;
  view?: 'management' | 'queue' | 'diagnostics' | 'actions';
  onNavigate?: (path: string) => void;
}

export const SyncCenterPage: React.FC<SyncCenterPageProps> = ({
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
  const title = mode === 'repair'
    ? (ar ? 'صيانة أخطاء المزامنة' : 'Sync error maintenance')
    : view === 'queue'
      ? (ar ? 'حالة المزامنة' : 'Sync status')
      : view === 'diagnostics'
        ? (ar ? 'تشخيصات المطورين' : 'Developer diagnostics')
        : view === 'actions'
          ? (ar ? 'إجراءات المزامنة السريعة' : 'Quick sync actions')
          : (ar ? 'إدارة المزامنة' : 'Sync management');

  return (
    <div className="mx-auto w-full max-w-none min-w-0 space-y-5">
      <header className="border-b border-gray-200/80 pb-4 dark:border-[#24483f]/80">
        <div className="flex items-center gap-2">
          {mode === 'repair' && onBack && (
            <button type="button" onClick={onBack} className="rounded-lg p-1 text-gray-500 hover:bg-gray-100 dark:text-[#a8c5b5] dark:hover:bg-[#0c312b]" aria-label={ar ? 'رجوع' : 'Back'}>
              <span className="sr-only">{ar ? 'رجوع' : 'Back'}</span>
              {ar ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
            </button>
          )}
          <h1 className="text-base font-semibold tracking-tight text-gray-900 dark:text-[#daf1de]">{title}</h1>
        </div>
      </header>

      {mode === 'repair' ? (
        <SyncErrorRepairPage onOpenDay={onOpenDay} selectedDayId={selectedDayId} onSelectDay={onSelectDay} />
      ) : (
        <>
          <SyncCenter view={view} onNavigate={onNavigate} />
          {view === 'actions' && canManageRepair && <div className="pt-2"><SyncEngineCleanup /></div>}
        </>
      )}
    </div>
  );
};
