import React, { useState } from 'react';
import { Sidebar } from './Sidebar';
import { MobileNav } from './MobileNav';
import { Header } from './Header';
import { UserSession } from '../../services/auth/authService';
import { useAdminNotificationCount } from '../../hooks/useAdminNotificationCount';
import SarahFloatingAssistant from './SarahFloatingAssistant';
import SarahLiveFloatingAssistant from './SarahLiveFloatingAssistant';

export interface AuthenticatedLayoutProps {
  currentPath: string;
  userSession: UserSession | null;
  onNavigate: (path: string) => void;
  children: React.ReactNode;
}

export const AuthenticatedLayout: React.FC<AuthenticatedLayoutProps> = ({
  currentPath,
  userSession,
  onNavigate,
  children,
}) => {
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const notificationCounts = useAdminNotificationCount(Boolean(userSession));
  const isPurchaseWorkspace = currentPath === '/app/purchases' || currentPath.startsWith('/app/purchases/');

  if (isPurchaseWorkspace) {
    return <div className="min-h-screen bg-gray-50 dark:bg-[#061f1c] text-gray-900 dark:text-gray-100" dir="rtl">
      <main className="min-h-screen w-full">{children}</main>
      <SarahFloatingAssistant userSession={userSession} currentPath={currentPath} onNavigate={onNavigate} />
      <SarahLiveFloatingAssistant />
    </div>;
  }

  return (
    <div className="min-h-screen flex flex-col md:flex-row bg-gray-50 dark:bg-transparent text-gray-900 dark:text-gray-100">
      <Sidebar currentPath={currentPath} userSession={userSession} onNavigate={onNavigate} notificationCount={notificationCounts.notifications} customerAccountCount={notificationCounts.customerAccounts} />
      <MobileNav
        isOpen={mobileNavOpen}
        onClose={() => setMobileNavOpen(false)}
        currentPath={currentPath}
        userSession={userSession}
        notificationCount={notificationCounts.notifications}
        customerAccountCount={notificationCounts.customerAccounts}
        onNavigate={onNavigate}
      />
      <div className="flex-1 flex flex-col min-w-0">
        <Header
          onOpenMobileNav={() => setMobileNavOpen(true)}
          currentPath={currentPath}
          notificationCount={notificationCounts.notifications}
        />
        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-7xl w-full mx-auto">{children}</main>
      </div>
      <SarahFloatingAssistant userSession={userSession} currentPath={currentPath} onNavigate={onNavigate} />
    </div>
  );
};
