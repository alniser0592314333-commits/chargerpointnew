import React from 'react';
import { Activity, ChevronLeft, ChevronRight, RefreshCw, Wrench } from 'lucide-react';
import { useI18n } from '../../i18n/i18nContext';

interface SyncSettingsPageProps {
  onNavigate: (path: string) => void;
  canManageRepair: boolean;
}

export const SyncSettingsPage: React.FC<SyncSettingsPageProps> = ({ onNavigate, canManageRepair }) => {
  const { locale, isRTL } = useI18n();
  const ar = locale === 'ar';
  const Arrow = isRTL ? ChevronLeft : ChevronRight;

  const options = [
    ...(canManageRepair ? [{
      title: ar ? 'صيانة الأخطاء' : 'Error maintenance',
      description: ar ? 'عرض الأيام المتأثرة وتشخيص أخطاء المزامنة ومعالجتها.' : 'Review affected days, diagnose sync errors, and repair them.',
      icon: Wrench,
      path: '/app/sync-repair',
    }] : []),
    {
      title: ar ? 'إدارة المزامنة' : 'Sync management',
      description: ar ? 'متابعة حالة المزامنة والعمليات والبيانات المرتبطة بها.' : 'View sync status, operations, and related data.',
      icon: Activity,
      path: '/app/sync',
    },
  ];

  return (
    <div className="mx-auto w-full max-w-3xl space-y-5">
      <header className="border-b border-gray-200/80 pb-4 dark:border-[#24483f]/80">
        <div className="flex items-center gap-2">
          <RefreshCw className="h-5 w-5 text-emerald-700 dark:text-[#8eb698]" />
          <h1 className="text-xl font-bold text-gray-900 dark:text-[#daf1de]">{ar ? 'المزامنة' : 'Synchronization'}</h1>
        </div>
      </header>
      <div className="space-y-3">
        {options.map(({ title, description, icon: Icon, path }) => (
          <button
            key={path}
            type="button"
            onClick={() => onNavigate(path)}
            className="group flex w-full items-center gap-4 rounded-2xl border border-gray-200/80 bg-white/80 p-4 text-start shadow-sm transition-colors hover:border-emerald-300 hover:bg-emerald-50/50 dark:border-[#24483f] dark:bg-[#082720]/70 dark:hover:border-[#39715f] dark:hover:bg-[#0c312b]/70"
          >
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-emerald-100 bg-emerald-50 text-emerald-700 dark:border-[#285347] dark:bg-[#0c312b] dark:text-[#8eb698]">
              <Icon className="h-5 w-5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-bold text-gray-900 dark:text-[#daf1de]">{title}</span>
              <span className="mt-1 block text-xs leading-5 text-gray-500 dark:text-[#a8c5b5]">{description}</span>
            </span>
            <Arrow className="h-4 w-4 shrink-0 text-gray-400 transition-colors group-hover:text-emerald-700 dark:group-hover:text-[#daf1de]" />
          </button>
        ))}
      </div>
    </div>
  );
};
