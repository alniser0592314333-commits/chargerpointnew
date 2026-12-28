import React, { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useI18n } from '../../i18n/i18nContext';
import { UserSession } from '../../services/auth/authService';

export interface MobileNavProps {
  isOpen: boolean;
  onClose: () => void;
  currentPath: string;
  userSession: UserSession | null;
  notificationCount?: number;
  customerAccountCount?: number;
  onNavigate: (path: string) => void;
}

export const MobileNav: React.FC<MobileNavProps> = ({ isOpen, onClose, currentPath, userSession, notificationCount = 0, customerAccountCount = 0, onNavigate }) => {
  const { t, locale } = useI18n();
  const isSyncRoute = currentPath === '/app/sync' || currentPath.startsWith('/app/sync?') || currentPath.startsWith('/app/sync-repair');
  const [syncExpanded, setSyncExpanded] = useState(isSyncRoute);

  if (!isOpen) return null;

  const isSuperAdmin = Boolean(userSession && String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN');
  const hasAdminManage = isSuperAdmin || Boolean(userSession?.permissions?.includes('admin:manage'));
  const canManageCustomerAccounts = isSuperAdmin || Boolean(userSession?.permissions?.some((permission) => ['customers:manage', 'customer_accounts:manage', 'customer_accounts:reset', 'admin:manage'].includes(permission)));

  const navItems: Array<{ id: string; label: string; badge?: number }> = [
    { id: '/app', label: t('navHome') },
    ...(isSuperAdmin || Boolean(userSession?.permissions?.includes('ai:use')) ? [{ id: '/app/sarah', label: locale === 'ar' ? 'سارة — المساعد الذكي' : 'Sarah AI Assistant' }] : []),
    { id: '/app/days', label: t('navDaysOrders') },
    { id: '/app/customers', label: t('navCustomers') },
    { id: '/app/purchases', label: locale === 'ar' ? 'دفتر المشتريات' : 'Purchase Book' },
    { id: '/app/messages', label: locale === 'ar' ? 'الرسائل والتواصل' : 'Messages & Communication' },
    { id: '/app/financials', label: t('navFinancials') },
    ...(isSuperAdmin || Boolean(userSession?.permissions?.includes('admin:manage')) ? [{ id: '/app/events', label: locale === 'ar' ? 'الأحداث' : 'Events' }] : []),
    ...(isSuperAdmin || Boolean(userSession?.permissions?.some((permission) => ['goals:view', 'goals:requests:view', 'goals:manage', 'goals:approve'].includes(permission))) ? [{ id: '/app/goals', label: t('navGoals') }] : []),
    { id: '/app/notifications', label: t('navNotificationsRequests'), badge: notificationCount },
    ...(canManageCustomerAccounts ? [{ id: '/app/customer-accounts', label: locale === 'ar' ? 'حسابات العملاء وكلمات السر' : 'Customer Accounts & Passwords', badge: customerAccountCount }] : []),
    { id: '/app/settings/qr', label: t('navQrDesign') },
    ...(hasAdminManage ? [{ id: '/app/settings/admins', label: t('navAdminMgmt') }] : []),
    { id: '/app/settings', label: t('navSettings') },
    ...(isSuperAdmin || Boolean(userSession?.permissions?.some(permission => ['sync:manage', 'sync:view', 'settings:manage'].includes(permission))) ? [{ id: '/app/sync', label: locale === 'ar' ? 'المزامنة' : 'Sync' }] : []),
  ];

  return (
    <div className="fixed inset-0 z-50 flex md:hidden">
      <div className="fixed inset-0 bg-black/50" onClick={onClose} />
      <div className="relative z-50 flex flex-col w-72 max-w-full bg-white dark:bg-[#06201c] h-full border-e border-gray-200 dark:border-[#123d37] transition-colors">
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 dark:border-[#123d37]">
          <h2 className="font-bold text-gray-900 dark:text-[#daf1de]">{t('menu')}</h2>
          <button onClick={onClose} className="text-gray-500 dark:text-[#8eb698] hover:text-gray-700 dark:hover:text-[#daf1de] p-1 cursor-pointer">
            ✕
          </button>
        </div>
        <nav className="flex-1 p-2 space-y-1 overflow-y-auto">
          {navItems.map((item) => {
            if (item.id === '/app/sync') {
              return (
                <div key={item.id}>
                  <button type="button" aria-expanded={syncExpanded} onClick={() => setSyncExpanded(value => !value)} className={`w-full flex items-center justify-between gap-2 text-start px-3 py-2 rounded-md text-sm transition-colors cursor-pointer ${isSyncRoute ? 'bg-gray-100 dark:bg-[#0c312b] font-semibold text-gray-900 dark:text-[#daf1de]' : 'text-gray-600 dark:text-[#8eb698] hover:bg-gray-50 dark:hover:bg-[#092722] hover:text-gray-900 dark:hover:text-[#daf1de]'}`}>
                    <span>{item.label}</span><ChevronDown className={`h-4 w-4 transition-transform ${syncExpanded ? 'rotate-180' : ''}`} />
                  </button>
                  {syncExpanded && <div className="mt-1 ms-3 space-y-1 border-s border-gray-200 dark:border-[#24483f] ps-2">
                    <button type="button" onClick={() => { onNavigate('/app/sync'); onClose(); }} className={`w-full rounded-md px-3 py-2 text-start text-sm transition-colors ${currentPath === '/app/sync' ? 'font-semibold text-emerald-800 bg-emerald-50/70 dark:text-[#daf1de] dark:bg-[#0c312b]' : 'text-gray-500 hover:bg-gray-50 dark:text-[#8eb698] dark:hover:bg-[#092722]'}`}>{locale === 'ar' ? 'محرك المزامنة' : 'Sync engine'}</button>
                    {(isSuperAdmin || Boolean(userSession?.permissions?.includes('settings:manage'))) && <button type="button" onClick={() => { onNavigate('/app/sync-repair'); onClose(); }} className={`w-full rounded-md px-3 py-2 text-start text-sm transition-colors ${currentPath.startsWith('/app/sync-repair') ? 'font-semibold text-emerald-800 bg-emerald-50/70 dark:text-[#daf1de] dark:bg-[#0c312b]' : 'text-gray-500 hover:bg-gray-50 dark:text-[#8eb698] dark:hover:bg-[#092722]'}`}>{locale === 'ar' ? 'صيانة الأخطاء' : 'Error maintenance'}</button>}
                  </div>}
                </div>
              );
            }
            const isActive =
              currentPath === item.id ||
              (item.id === '/app/days' && currentPath.startsWith('/app/days/')) ||
            (item.id === '/app/sarah' && currentPath.startsWith('/app/sarah')) ||
              (item.id === '/app/purchases' && currentPath.startsWith('/app/purchases')) ||
            (item.id === '/app/sync' && (currentPath === '/app/sync' || currentPath.startsWith('/app/sync?') || currentPath.startsWith('/app/sync-repair')));
            return (
              <button
                key={item.id}
                onClick={() => {
                  onNavigate(item.id);
                  onClose();
                }}
                className={`w-full flex items-center gap-2 text-start px-3 py-2 rounded-md text-sm transition-colors cursor-pointer ${
                  isActive
                    ? 'bg-gray-100 dark:bg-[#0c312b] font-semibold text-gray-900 dark:text-[#daf1de] border-s-2 border-transparent dark:border-[#8eb698]'
                    : 'text-gray-600 dark:text-[#8eb698] hover:bg-gray-50 dark:hover:bg-[#092722] hover:text-gray-900 dark:hover:text-[#daf1de]'
                }`}
              >
                <span>{item.label}</span>
                {Boolean(item.badge) && <span aria-label={item.label + ': ' + item.badge} className="ms-auto inline-flex min-w-5 h-5 items-center justify-center rounded-full bg-rose-600 px-1.5 text-[10px] font-extrabold leading-none text-white">{Number(item.badge) > 99 ? '99+' : item.badge}</span>}
              </button>
            );
          })}
        </nav>
      </div>
    </div>
  );
};
