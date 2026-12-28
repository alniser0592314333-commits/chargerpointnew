import React from 'react';
import { RefreshCw } from 'lucide-react';
import { useI18n } from '../../i18n/i18nContext';
import { SyncCenter } from './SyncCenter';

export const SyncCenterPage: React.FC = () => {
  const { locale } = useI18n();
  return (
    <div className="mx-auto w-full max-w-5xl space-y-5">
      <header className="border-b border-gray-200 dark:border-[#24483f] pb-4">
        <div className="flex items-center gap-2">
          <RefreshCw className="h-5 w-5 text-emerald-700 dark:text-[#8eb698]" />
          <h1 className="text-xl font-bold text-gray-900 dark:text-[#daf1de]">
            {locale === 'ar' ? 'المزامنة وحالة النظام' : 'Sync & System Status'}
          </h1>
        </div>
      </header>
      <SyncCenter />
    </div>
  );
};
