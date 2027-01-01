/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { PushNotifications } from '@capacitor/push-notifications';
import { ThemeProvider } from './theme/themeContext';
import { I18nProvider } from './i18n/i18nContext';
import { ToastProvider, useToast } from './components/ui/Toast';
import { AuthenticatedLayout } from './components/shell/AuthenticatedLayout';
import { LoginPage } from './components/pages/LoginPage';
import { ResetPasswordPage } from './components/pages/ResetPasswordPage';
import { authService } from './services/auth/authService';
import { saveAdminQuickLoginToken, removeSavedAdminQuickLoginTokensForUser } from './services/auth/accountBiometric';
import { isCurrentAccountSessionActive, registerCurrentAccountSession } from './services/auth/accountSessionService';
import { refreshStoreFromRemote, ensureStoreHydrated, subscribeStoreBootstrapProgress } from './components/pages/dayOrdersStore';
import type { StoreBootstrapProgress } from './components/pages/dayOrdersStore';
import { globalSyncBridge } from './infrastructure/sync/syncBridge';
import { syncEventEmitter } from './infrastructure/sync/syncEngine';
import { HomePage } from './components/pages/HomePage';
import { SarahChatPage } from './components/pages/SarahChatPage';
import SarahFloatingAssistant from './components/shell/SarahFloatingAssistant';
import { DaysOrdersPage } from './components/pages/DaysOrdersPage';
import { DayDetailPage } from './components/pages/DayDetailPage';
import { AddOrderPage } from './components/pages/AddOrderPage';
import { EditOrderPage } from './components/pages/EditOrderPage';
import { FeaturePlaceholderPage } from './components/pages/FeaturePlaceholderPage';
import { CustomersPage } from './components/pages/CustomersPage';
import { CustomerLinkSmsPage } from './components/pages/CustomerLinkSmsPage';
import { MessageCenterHomePage } from './components/pages/MessageCenterHomePage';
import { BalanceTopUpSmsTemplatePage } from './components/pages/BalanceTopUpSmsTemplatePage';
import { SmsCampaignArchivePage } from './components/pages/SmsCampaignArchivePage';
import { CustomerDetailPage } from './components/pages/CustomerDetailPage';
import { CustomerQrDesignPage } from './components/pages/CustomerQrDesignPage';
import { CustomerQrPage } from './components/pages/CustomerQrPage';
import { OrderQrPage } from './components/pages/OrderQrPage';
import { CustomerAccountPage } from './components/pages/CustomerAccountPage';
import { PublicOrderPage } from './components/pages/PublicOrderPage';
import { PublicPaymentPage } from './components/pages/PublicPaymentPage';
import { PublicAboutPage } from './components/pages/PublicAboutPage';
import { PublicAppDownloadPage } from './components/pages/PublicAppDownloadPage';
import { PublicServicesPage } from './components/pages/PublicServicesPage';
import { FinancialsPage } from './components/pages/FinancialsPage';
import { FinancialCustomersPage } from './components/pages/FinancialCustomersPage';
import { FinancialCustomerDetailPage } from './components/pages/FinancialCustomerDetailPage';
import { FinancialPendingPaymentsPage } from './components/pages/FinancialPendingPaymentsPage';
import { FinancialPaymentHistoryPage } from './components/pages/FinancialPaymentHistoryPage';
import { PurchaseBookPage } from './components/pages/PurchaseBookPage';
import { GoalsPage } from './components/pages/GoalsPage';
import { CustomerPortalEventsAdminPage } from './components/pages/CustomerPortalEventsAdminPage';
import { NotificationsRequestsPage } from './components/pages/NotificationsRequestsPage';
import { CustomerAccountNotificationsPanel } from './components/pages/CustomerAccountNotificationsPanel';
import { SettingsPage } from './components/pages/SettingsPage';
import { SyncCenterPage } from './components/settings/SyncCenterPage';
import { SyncSettingsPage } from './components/settings/SyncSettingsPage';
import { WhatsAppRecoveryInboxPage } from './components/pages/WhatsAppRecoveryInboxPage';
import { RenumberDayPage } from './components/pages/RenumberDayPage';
import { DeepOrderCleanupPage } from './components/pages/DeepOrderCleanupPage';
import { DeepCustomerDeletionPage } from './components/pages/DeepCustomerDeletionPage';
import { OrderCustomerTransferPage } from './components/pages/OrderCustomerTransferPage';
import { QrDesignSettingsPage } from './components/pages/QrDesignSettingsPage';
import { DeviceTypesPage } from './components/pages/DeviceTypesPage';
import { NotFoundPage } from './components/pages/NotFoundPage';
import { UnauthorizedPage } from './components/pages/UnauthorizedPage';
import { AdminManagementPage } from './components/pages/AdminManagementPage';
import { UserSession } from './services/auth/authService';
import { getSupabaseAuthToken, registerSuspensionHandler, setSupabaseAuthToken } from './services/supabase/client';
import { startNativePushNotifications, stopNativePushNotifications } from './services/nativePushNotifications';
import { ShieldAlert } from 'lucide-react';
import { DesignSystemPlayground } from './components/playground/DesignSystemPlayground';
import { Button } from './components/ui/Button';
import { resolveLogicalBackPath } from './navigation/backNavigation';

export function parseRoute(pathAndHash: string): { pathname: string; hash: string; search: string } {
  try {
    const dummyOrigin = 'http://localhost';
    const url = new URL(pathAndHash, dummyOrigin);
    return {
      // The installed PWA starts at /app/ while the canonical application route is /app.
      // Normalize the trailing slash so installed and browser launches share one route state.
      pathname: url.pathname === '/app/' ? '/app' : url.pathname,
      hash: url.hash,
      search: url.search,
    };
  } catch {
    const cleanPath = pathAndHash.split('#')[0].split('?')[0];
    const hash = pathAndHash.includes('#') ? '#' + pathAndHash.split('#')[1] : '';
    const search = pathAndHash.includes('?') ? '?' + pathAndHash.split('?')[1].split('#')[0] : '';
    return { pathname: cleanPath, hash, search };
  }
}


function isPublicPortalPath(pathname: string): boolean {
  // The public web root is the customer landing page. Keep native admin builds
  // isolated from all public customer entry points.
  return import.meta.env.VITE_APP_VARIANT !== 'admin' && (
    pathname === '/' ||
    pathname === '/public/about' ||
    pathname === '/public/services' ||
    pathname === '/download' ||
    pathname.startsWith('/c/') ||
    pathname.startsWith('/o/') ||
    pathname.startsWith('/pay/') ||
    pathname.startsWith('/public/order/') ||
    pathname.startsWith('/public/qr/customer/') ||
    pathname.startsWith('/public/qr/order/')
  );
}


function scrollActiveViewToTop(): boolean {
  const root = document.scrollingElement as HTMLElement | null;
  if (window.scrollY > 1 || (root?.scrollTop ?? 0) > 1) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return true;
  }

  const candidates = Array.from(document.querySelectorAll<HTMLElement>('*')).filter((element) => {
    if (element.scrollTop <= 1 || element.scrollHeight <= element.clientHeight + 8) return false;
    const overflowY = window.getComputedStyle(element).overflowY;
    if (!['auto', 'scroll', 'overlay'].includes(overflowY)) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
  });
  if (candidates.length === 0) return false;

  const depth = (element: HTMLElement) => {
    let value = 0;
    let parent: HTMLElement | null = element;
    while (parent) { value += 1; parent = parent.parentElement; }
    return value;
  };
  const deepest = candidates.reduce((best, element) => depth(element) > depth(best) ? element : best);
  deepest.scrollTo({ top: 0, behavior: 'smooth' });
  return true;
}

function SyncOrderNumberNotice() {
  const { showToast } = useToast();

  useEffect(() => syncEventEmitter.subscribe((event) => {
    if (event.type !== 'order_number_reassigned') return;
    const message = document.documentElement.lang === 'en'
      ? `Order number changed from #${event.oldNumber} to #${event.newNumber} because another device already used #${event.oldNumber}.`
      : `تم تعديل رقم الطلب تلقائيًا من #${event.oldNumber} إلى #${event.newNumber} لأن جهازًا آخر سبق واستخدم الرقم #${event.oldNumber}.`;
    showToast(message, 'info');
  }), [showToast]);

  return null;
}

export default function App() {
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [isAuthChecking, setIsAuthChecking] = useState<boolean>(true);
  const [userSession, setUserSession] = useState<UserSession | null>(null);

  // Supabase Auth is persisted per origin, so signing into another account in a
  // second tab changes the identity shared by every tab. A storage event is not
  // emitted in the tab that performed the write; the initiating tab continues
  // through its normal login/logout flow. Other tabs must discard their in-memory
  // role, permissions and read models by restarting against the newly selected
  // persisted identity. Token rotation for the same user only updates the bearer.
  useEffect(() => {
    const authStorageKey = 'supabase_auth_session';
    const readIdentity = (raw: string | null): { userId: string; accessToken: string } | null => {
      if (!raw) return null;
      try {
        const value = JSON.parse(raw);
        const userId = typeof value?.user?.id === 'string' ? value.user.id : '';
        const accessToken = typeof value?.access_token === 'string' ? value.access_token : '';
        return userId && accessToken ? { userId, accessToken } : null;
      } catch {
        return null;
      }
    };

    const handleAuthStorageChange = (event: StorageEvent) => {
      if (event.key !== authStorageKey) return;
      const previous = readIdentity(event.oldValue);
      const next = readIdentity(event.newValue);
      setSupabaseAuthToken(next?.accessToken || null);

      if (previous?.userId !== next?.userId) {
        // Do not keep the previous account's React permissions or in-memory
        // operational maps alive under a different shared Auth identity.
        window.location.reload();
      }
    };

    window.addEventListener('storage', handleAuthStorageChange);
    return () => window.removeEventListener('storage', handleAuthStorageChange);
  }, []);

  useEffect(() => {
    if (!userSession) return;
    void startNativePushNotifications('admin', () => getSupabaseAuthToken(), document.documentElement.lang);
  }, [userSession?.authUserId]);

  useEffect(() => {
    if (!Capacitor.isNativePlatform() || import.meta.env.MODE !== 'admin' || !isAuthenticated) return;
    let disposed = false;
    let listener: { remove: () => Promise<void> } | null = null;
    void PushNotifications.addListener('pushNotificationReceived', () => {
      if (disposed || document.visibilityState !== 'visible' || navigator.onLine === false) return;
      void globalSyncBridge.requestLatestDataReload().catch((error) => {
        console.warn('Push-triggered admin data refresh failed; periodic sync will retry.', error);
      });
    }).then((handle) => {
      if (disposed) void handle.remove();
      else listener = handle;
    }).catch((error) => {
      console.warn('Admin push refresh listener unavailable; periodic sync remains active.', error);
    });
    return () => {
      disposed = true;
      if (listener) void listener.remove();
    };
  }, [isAuthenticated]);
  const [isSuspended, setIsSuspended] = useState<boolean>(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [isBootRetrying, setIsBootRetrying] = useState(false);
  const [bootstrapProgress, setBootstrapProgress] = useState<StoreBootstrapProgress>({
    phase: 'IDLE', percent: 0, completedRows: 0, totalRows: 0, message: '',
  });
  const [currentPath, setCurrentPathState] = useState(() => {
    const pathname = window.location.pathname || '/';
    const locationSuffix = window.location.search + window.location.hash;
    // Web root is the public customer landing page; admin/native builds retain /app.
    if (pathname === '/' && import.meta.env.VITE_APP_VARIANT !== 'admin') return '/' + locationSuffix;
    return (pathname !== '/' ? pathname : '/app') + locationSuffix;
  });

  // Public QR links must load the isolated customer entry point, never remain inside the admin SPA.
  // Centralized Navigate function syncing with window.history
  const navigate = (newPath: string, replace = false) => {
    if (isPublicPortalPath(parseRoute(newPath).pathname) && !isPublicPortalPath(parseRoute(currentPath).pathname)) {
      window.location.assign(newPath);
      return;
    }
    if (replace) {
      window.history.replaceState({ path: newPath }, '', newPath);
    } else if (newPath !== currentPath) {
      window.history.pushState({ path: newPath }, '', newPath);
    }
    setCurrentPathState(newPath);
  };

  useEffect(() => subscribeStoreBootstrapProgress(setBootstrapProgress), []);

  // Authoritatively check auth, then gate application access on local store readiness.
  useEffect(() => {
    let isMounted = true;

    // Public capability routes must not inspect an existing admin session or
    // hydrate/pull the administrator's local and remote business data.
    if (isPublicPortalPath(parseRoute(window.location.pathname).pathname)) {
      setIsAuthenticated(false);
      setUserSession(null);
      setIsAuthChecking(false);
      return () => { isMounted = false; };
    }

    let authenticatedSession: UserSession | null = null;
    const initAuth = async () => {
      try {
        const result = await authService.captureAuthCallback().catch(() => ({ session: null, error: 'Error', type: null }));
        if (result.type === 'recovery') navigate('/reset-password', true);

        authenticatedSession = await authService.getCurrentSession();
        if (isMounted) {
          setIsAuthenticated(Boolean(authenticatedSession));
          setUserSession(authenticatedSession);
        }

        if (authenticatedSession) {
          // Register the current Auth session and immediately detect a previously revoked session.
          // Rollout/network failures remain non-blocking; a confirmed revocation is not.
          try {
            await registerCurrentAccountSession();
          } catch (sessionRegistrationError) {
            console.warn('Account session registration is unavailable; continuing normal startup.', sessionRegistrationError);
          }
          try {
            if (!(await isCurrentAccountSessionActive())) {
              await stopNativePushNotifications();
              await authService.logout();
              authenticatedSession = null;
              if (isMounted) {
                setIsAuthenticated(false);
                setUserSession(null);
              }
              return;
            }
          } catch (sessionCheckError) {
            console.warn('Account session verification is unavailable; continuing normal startup.', sessionCheckError);
          }
        }

        if (authenticatedSession) {
          // Never suppress bootstrap errors: a fresh device must not open on an
          // empty or partially hydrated model. Existing local data remains usable
          // when a remote read fails before any local replacement begins.
          await ensureStoreHydrated();
          // Local hydration is the launch prerequisite. A remote refresh is best-effort:
          // losing connectivity must not turn an already hydrated offline database into
          // a startup error screen. Server-authoritative mutations still require network.
          if (typeof navigator === 'undefined' || navigator.onLine !== false) {
            try {
              await refreshStoreFromRemote();
            } catch (remoteRefreshError) {
              console.warn('Remote refresh unavailable; opening the hydrated local store.', remoteRefreshError);
            }
          }
        }
      } catch (error: any) {
        if (isMounted) {
          if (authenticatedSession) {
            setIsAuthenticated(true);
            setUserSession(authenticatedSession);
            setBootError(error?.message || 'STORE_BOOTSTRAP_FAILED');
          } else {
            setIsAuthenticated(false);
          }
        }
      } finally {
        if (isMounted) setIsAuthChecking(false);
      }
    };
    void initAuth();
    return () => { isMounted = false; };
  }, []);

  const retryStoreBootstrap = async () => {
    if (isBootRetrying) return;
    setIsBootRetrying(true);
    try {
      await ensureStoreHydrated();
      await refreshStoreFromRemote();
      setBootError(null);
    } catch (error: any) {
      setBootError(error?.message || 'STORE_BOOTSTRAP_FAILED');
    } finally {
      setIsBootRetrying(false);
    }
  };

  // Low-cost pull-only refresh while the authenticated app is visible.
  // Push remains event-driven by the existing Outbox coordinator.
  useEffect(() => {
    if (!isAuthenticated || isSuspended || isAuthChecking || bootError) return;
    let active = false;
    let lastSessionCheckAt = 0;
    const pullLatest = async () => {
      if (active || document.visibilityState !== 'visible' || navigator.onLine === false) return;
      active = true;
      try {
        // Keep the local UI fresh frequently, while the authoritative session
        // revocation check runs on a bounded cadence instead of every data pull.
        if (Date.now() - lastSessionCheckAt >= 30_000) {
          lastSessionCheckAt = Date.now();
          try {
            const sessionActive = await isCurrentAccountSessionActive();
            if (!sessionActive) {
              await stopNativePushNotifications();
              await authService.logout();
              setIsAuthenticated(false);
              setUserSession(null);
              navigate('/app', true);
              return;
            }
          } catch (sessionCheckError) {
            // A network/RPC failure is not proof that the session was revoked.
            console.warn('Account session verification temporarily unavailable.', sessionCheckError);
          }
        }
        const result = await globalSyncBridge.requestLatestDataReload();
        if (result.needsReconciliation) await globalSyncBridge.notifyOutboxWorkAvailable();
      } catch (error) {
        console.warn('Background incremental pull failed; will retry on the next cycle:', error);
      } finally {
        active = false;
      }
    };
    const timer = window.setInterval(() => { void pullLatest(); }, 5_000);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void pullLatest();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    void pullLatest();
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [isAuthenticated, isSuspended, isAuthChecking, bootError]);

  // Register central suspension handler
  useEffect(() => {
    registerSuspensionHandler(() => {
      setIsSuspended(true);
    });
  }, []);

  // Revalidate the server session and permissions whenever the app returns
  // from background. Focus and visibility events can fire together, so serialize
  // the check to avoid duplicate token refreshes from the same WebView.
  useEffect(() => {
    let checkingSession = false;
    let pendingPermissionRefresh = false;
    const handleFocus = async () => {
      if (!isAuthenticated || isSuspended) return;
      if (checkingSession) {
        pendingPermissionRefresh = true;
        return;
      }
      checkingSession = true;
      try {
        try {
          const sessionActive = await isCurrentAccountSessionActive();
          if (!sessionActive) {
            await stopNativePushNotifications();
            await authService.logout();
            setIsAuthenticated(false);
            setUserSession(null);
            navigate('/app', true);
            return;
          }
        } catch (sessionCheckError) {
          // A network/RPC failure is not proof that the session was revoked.
          console.warn('Account session verification temporarily unavailable.', sessionCheckError);
        }
        const session = await authService.getCurrentSession(true); // Authoritatively refresh role and permissions
        if (!session) {
          await stopNativePushNotifications();
          setIsAuthenticated(false);
          setUserSession(null);
          setIsSuspended(false);
          navigate('/login', true);
          return;
        }
        // Apply the server-refreshed role/permissions to React state. Merely
        // fetching the profile without updating this state leaves stale UI grants.
        setUserSession(session);
      } catch {
        // A transient network failure is not treated as confirmed session revocation.
      } finally {
        checkingSession = false;
        if (pendingPermissionRefresh) {
          pendingPermissionRefresh = false;
          void handleFocus();
        }
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void handleFocus();
    };
    const onPermissionsInvalidated = (event: Event) => {
      const detail = (event as CustomEvent<{ authUserId?: string }>).detail;
      if (!detail?.authUserId || detail.authUserId !== userSession?.authUserId) return;
      // Serialize with focus refreshes. This reloads the current server profile;
      // it does not trust the Realtime payload as a source of permissions.
      void handleFocus();
    };
    window.addEventListener('focus', handleFocus);
    window.addEventListener('cp-admin-permissions-invalidated', onPermissionsInvalidated);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('cp-admin-permissions-invalidated', onPermissionsInvalidated);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [isAuthenticated, isSuspended, userSession?.authUserId]);

  // Back actions use the route's semantic parent, never the raw visit stack.
  const goBack = (fallbackPath: string) => {
    navigate(fallbackPath, true);
  };

  // One semantic Back handler serves Android's native button and edge swipes.
  // A scrollable page returns to its top before the route hierarchy moves.
  useEffect(() => {
    const handleBack = () => {
      const backEvent = new Event('app:logical-back', { cancelable: true });
      window.dispatchEvent(backEvent);
      if (backEvent.defaultPrevented) return;
      if (scrollActiveViewToTop()) return;

      const parentPath = resolveLogicalBackPath(currentPath);
      if (parentPath) navigate(parentPath, true);
      // At /app (or /login), deliberately remain in the app rather than exit
      // because of a stale WebView history entry.
    };

    let startX = 0;
    let startY = 0;
    let startedAtEdge = false;
    const handleTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) { startedAtEdge = false; return; }
      startX = event.touches[0].clientX;
      startY = event.touches[0].clientY;
      startedAtEdge = startX <= 32 || startX >= window.innerWidth - 32;
    };
    const handleTouchEnd = (event: TouchEvent) => {
      if (!startedAtEdge || event.changedTouches.length !== 1) { startedAtEdge = false; return; }
      startedAtEdge = false;
      const deltaX = event.changedTouches[0].clientX - startX;
      const deltaY = Math.abs(event.changedTouches[0].clientY - startY);
      if (Math.abs(deltaX) < 60 || deltaY > 80) return;
      handleBack();
    };

    window.addEventListener('touchstart', handleTouchStart, { passive: true });
    window.addEventListener('touchend', handleTouchEnd, { passive: true });
    const nativeBackListener = CapacitorApp.addListener('backButton', handleBack);
    return () => {
      window.removeEventListener('touchstart', handleTouchStart);
      window.removeEventListener('touchend', handleTouchEnd);
      void nativeBackListener.then((listener) => listener.remove()).catch(() => undefined);
    };
  }, [currentPath]);

  // Listen to browser Back/Forward (popstate)
  useEffect(() => {
    // Save initial history state if empty
    if (!window.history.state || !window.history.state.path) {
      window.history.replaceState({ path: currentPath }, '', currentPath);
    }

    const handlePopState = () => {
      // Browser/Android Back also follows the app's logical hierarchy. The
      // browser has already moved one history entry, so restore the URL to the
      // semantic parent instead of displaying whichever page was visited last.
      const activePath = currentPath;
      const backEvent = new Event('app:logical-back', { cancelable: true });
      window.dispatchEvent(backEvent);

      if (backEvent.defaultPrevented) {
        window.history.replaceState({ path: activePath }, '', activePath);
        setCurrentPathState(activePath);
        return;
      }

      if (scrollActiveViewToTop()) {
        window.history.replaceState({ path: activePath }, '', activePath);
        setCurrentPathState(activePath);
        return;
      }

      const parentPath = resolveLogicalBackPath(activePath);
      if (parentPath) {
        window.history.replaceState({ path: parentPath }, '', parentPath);
        setCurrentPathState(parentPath);
        return;
      }

      // At the app root, don't let stale entries from earlier navigation
      // expose an unrelated page or leave the application.
      window.history.pushState({ path: activePath }, '', activePath);
      setCurrentPathState(activePath);
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [currentPath]);

  const renderContent = () => {
    const { pathname, search } = parseRoute(currentPath);

    // Public customer routes remain part of the web app, but are compiled out
    // of the dedicated administrator APK.
    if (import.meta.env.VITE_APP_VARIANT !== 'admin') {
      if (pathname === '/' || pathname === '/public/about') {
        return <PublicAboutPage />;
      }
      if (pathname === '/download') {
        return <PublicAppDownloadPage />;
      }
      if (pathname === '/public/services') {
        return <PublicServicesPage onOpenWallet={() => navigate('/c/portal?source=wallet-management')} />;
      }
      if (pathname.startsWith('/c/')) {
        const token = pathname.replace('/c/', '');
        return <CustomerAccountPage token={token} search={search} />;
      }
      if (pathname.startsWith('/public/qr/customer/')) {
        const token = pathname.replace('/public/qr/customer/', '');
        return <CustomerAccountPage token={token} />;
      }
      if (pathname.startsWith('/pay/')) {
        const token = pathname.replace('/pay/', '');
        return <PublicPaymentPage token={token} />;
      }
      if (pathname.startsWith('/o/')) {
        const token = pathname.replace('/o/', '');
        return <PublicOrderPage token={token} />;
      }
      if (pathname.startsWith('/public/order/')) {
        const token = pathname.replace('/public/order/', '');
        return <PublicOrderPage token={token} />;
      }
      if (pathname.startsWith('/public/qr/order/')) {
        const token = pathname.replace('/public/qr/order/', '');
        return <PublicOrderPage token={token} />;
      }
    }

    
    if (pathname === '/reset-password') {
      return <ResetPasswordPage onNavigate={(path) => navigate(path)} />;
    }

    if (bootError) {
      return (
        <div className="min-h-[70vh] flex items-center justify-center p-6">
          <div className="max-w-lg w-full rounded-2xl border border-amber-200 dark:border-amber-900/50 bg-white dark:bg-gray-900 p-6 space-y-4 text-center">
            <h2 className="text-xl font-bold text-gray-900 dark:text-white">تعذّر تجهيز قاعدة البيانات المحلية</h2>
            <p className="text-sm text-gray-600 dark:text-gray-300">لم نفتح النظام لأن التهيئة لم تكتمل بأمان. تأكد من الاتصال ثم أعد المحاولة. بياناتك المحلية لم تُعتبر جاهزة قبل التحقق.</p>
            <p className="text-xs text-gray-500 break-words">{bootError}</p>
            <Button variant="primary" disabled={isBootRetrying} onClick={() => void retryStoreBootstrap()} className="w-full">
              {isBootRetrying ? 'جارٍ إعادة المحاولة…' : 'إعادة المحاولة'}
            </Button>
          </div>
        </div>
      );
    }

    if (pathname === '/playground') {
      return (
        <div className="space-y-4">
          <div className="p-4 bg-white dark:bg-gray-900 border-b border-gray-200 dark:border-gray-800 flex justify-between items-center">
            <Button variant="outline" size="sm" onClick={() => navigate('/app')}>
              العودة إلى التطبيق الرئيسي
            </Button>
            <span className="text-xs text-gray-500">Design System Playground</span>
          </div>
          <DesignSystemPlayground />
        </div>
      );
    }

    if (isAuthChecking) {
      const showBootstrapProgress = bootstrapProgress.phase === 'FETCHING' || bootstrapProgress.phase === 'INSTALLING';
      return (
        <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-[#061f1c] p-6">
          <div className="w-full max-w-md flex flex-col items-center gap-4 rounded-2xl border border-gray-200 dark:border-emerald-900/40 bg-white/90 dark:bg-[#082a25] p-6 shadow-xl">
            <div className="w-8 h-8 border-2 border-emerald-500 border-t-transparent rounded-full animate-spin" />
            <div className="text-sm font-semibold text-gray-800 dark:text-emerald-100">جارٍ تجهيز النظام بأمان</div>
            {showBootstrapProgress && (
              <div className="w-full space-y-2">
                <div className="flex items-center justify-between gap-3 text-xs text-gray-600 dark:text-emerald-200">
                  <span>{bootstrapProgress.message}</span>
                  <span className="tabular-nums font-semibold">{bootstrapProgress.percent}%</span>
                </div>
                <div className="w-full h-2 rounded-full bg-gray-200 dark:bg-emerald-950 overflow-hidden">
                  <div className="h-full rounded-full bg-emerald-500 transition-all duration-200" style={{ width: `${bootstrapProgress.percent}%` }} />
                </div>
                {bootstrapProgress.totalRows > 0 && (
                  <div className="text-[11px] text-gray-500 dark:text-emerald-300 text-center">
                    {bootstrapProgress.completedRows.toLocaleString()} / {bootstrapProgress.totalRows.toLocaleString()} سجل تم تجهيزه
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      );
    }

    if (!isAuthenticated) {
      return (
        <LoginPage
          bootstrapProgress={bootstrapProgress}
          onLoginSuccess={async () => {
            // Login success is not application readiness. Complete local bootstrap
            // first; a rejected bootstrap is shown by LoginPage and can be retried.
            await ensureStoreHydrated();
            await refreshStoreFromRemote();
            const session = await authService.getCurrentSession();
            // Every supported login path (password, saved account, biometric,
            // Super Admin after BIN) has already reactivated its own Auth session
            // before committing the profile. Do not register it a second time here.
            if (!session) throw new Error('PROFILE_RPC_FAILED');
            setUserSession(session);
            setBootError(null);
            setIsAuthenticated(true);
            navigate('/app', true);
          }}
        />
      );
    }

    // Message center routes: a focused landing page and dedicated task pages.
    if (pathname === '/app/messages/payment-template') {
      return <BalanceTopUpSmsTemplatePage onBack={() => navigate('/app/messages')} />;
    }
    if (pathname === '/app/messages/archive') {
      return <SmsCampaignArchivePage onBack={() => navigate('/app/messages')} />;
    }
    const messageSection = pathname.startsWith('/app/messages/') ? pathname.slice('/app/messages/'.length) : '';
    if (['compose', 'templates', 'recipients', 'campaigns'].includes(messageSection)) {
      return <CustomerLinkSmsPage section={messageSection as 'compose' | 'templates' | 'recipients' | 'campaigns'} onBack={() => navigate('/app/messages')} onNavigate={(section) => navigate(section === 'archive' ? '/app/messages/archive' : `/app/messages/${section}`)} />;
    }

    // 1. Authenticated Customer QR Route
    if (pathname.startsWith('/app/qr/customer/')) {
      const customerId = pathname.replace('/app/qr/customer/', '');
      return <CustomerQrPage customerId={customerId} />;
    }

    if (pathname.includes('/add-order')) {
      const match = pathname.match(/\/app\/days\/([^/]+)\/add-order/);
      const dayId = match ? match[1] : pathname.split('/')[3] || '';
      return (
        <AddOrderPage
          dayId={dayId}
          onBack={() => goBack(`/app/days/${dayId}`)}
          onSuccess={(targetDayId) => navigate(`/app/days/${targetDayId}`, true)}
          onEditOrder={(targetDayId, orderId) =>
            navigate(`/app/days/${targetDayId}/orders/${orderId}/edit`)
          }
        />
      );
    }

    // 2. Order QR Route (Isolated regex match)
    const orderQrMatch = pathname.match(/\/app\/days\/([^/]+)\/orders\/([^/]+)\/qr/);
    if (orderQrMatch) {
      const dayId = orderQrMatch[1];
      const orderId = orderQrMatch[2];

      return (
        <OrderQrPage
          dayId={dayId}
          orderId={orderId}
          onBack={() => goBack(dayId ? `/app/days/${dayId}` : '/app/days')}
        />
      );
    }

    if (pathname.includes('/edit')) {
      const match = pathname.match(/\/app\/days\/([^/]+)\/orders\/([^/]+)\/edit/);
      const dayId = match ? match[1] : '';
      const orderId = match ? match[2] : pathname.split('/')[3] || '';

      return (
        <EditOrderPage
          dayId={dayId}
          orderId={orderId}
          onBack={() => goBack(dayId ? `/app/days/${dayId}` : '/app/days')}
          onSuccess={(targetDayId, targetOrderId) => {
            const targetPath = `/app/days/${targetDayId}#order-card-${targetOrderId}`;
            window.location.hash = `order-card-${targetOrderId}`;
            navigate(targetPath, true);
          }}
        />
      );
    }

    if (pathname === '/app/financials/payments') {
      return <FinancialPendingPaymentsPage onBack={() => navigate('/app/financials')} />;
    }

    if (pathname === '/app/financials/history') {
      return <FinancialPaymentHistoryPage onBack={() => navigate('/app/financials')} />;
    }

    if (pathname.startsWith('/app/financials/customers/') && pathname !== '/app/financials/customers') {
      const customerId = pathname.replace('/app/financials/customers/', '');
      return <FinancialCustomerDetailPage customerId={customerId} />;
    }

    if (pathname === '/app/financials/customers') {
      return (
        <FinancialCustomersPage
          onSelectCustomer={(customerId) => navigate(`/app/financials/customers/${customerId}`)}
        />
      );
    }

    const purchasePeriodMatch = pathname.match(/^\/app\/purchases\/month\/([^/]+)(?:\/week\/([^/]+)(?:\/day\/([^/]+))?)?$/);
    if (purchasePeriodMatch) {
      return <PurchaseBookPage viewLevel={purchasePeriodMatch[3] ? 'day' : purchasePeriodMatch[2] ? 'days' : 'weeks'} monthId={purchasePeriodMatch[1]} weekId={purchasePeriodMatch[2]} dayId={purchasePeriodMatch[3]} onNavigate={(path) => navigate(path)} />;
    }

    if (pathname.startsWith('/app/purchases/supplier/')) {
      const purchaseSupplierId = pathname.replace('/app/purchases/supplier/', '');
      return <PurchaseBookPage supplierId={purchaseSupplierId} onNavigate={(path) => navigate(path)} />;
    }

    if (pathname.startsWith('/app/customers/') && pathname !== '/app/customers') {
      const customerId = pathname.replace('/app/customers/', '');
      return (
        <CustomerDetailPage
          customerId={customerId}
          onNavigateToQr={(custID) => navigate(`/app/qr/customer/${custID}`)}
          onDeepDelete={(custID, custName) => navigate(`/app/settings/deep-customer-delete?customerId=${encodeURIComponent(custID)}&customerName=${encodeURIComponent(custName)}`)}
        />
      );
    }

    if (pathname.startsWith('/app/days/') && pathname !== '/app/days') {
      const dayId = pathname.replace('/app/days/', '');
      const routeParams = new URLSearchParams(search);
      return (
        <DayDetailPage
          dayId={dayId}
          syncRepairMode={routeParams.get('syncRepair') === '1' && Boolean(userSession && (String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN' || userSession.permissions.includes('settings:manage')))}
          syncRepairDayId={routeParams.get('repairDayId') || undefined}
          onBack={() => goBack('/app/days')}
          onAddOrder={(dId) => navigate(`/app/days/${dId}/add-order`)}
          onOpenOrderQr={(dId, oId) => navigate(`/app/days/${dId}/orders/${oId}/qr`)}
          onEditOrder={(dId, oId) => navigate(`/app/days/${dId}/orders/${oId}/edit`)}
        />
      );
    }

    switch (pathname) {
      case '/app/sarah': {
        const allowed = Boolean(userSession && (userSession.role === 'SUPER_ADMIN' || userSession.permissions.includes('ai:use')));
        if (!allowed) return <UnauthorizedPage />;
        return <SarahChatPage session={userSession} onExit={() => navigate("/app", true)} />;
      }
      case '/app':
        return (
          <HomePage
            onNavigate={(path) => navigate(path)}
            onSelectOrder={(dayId, orderId) => {
              window.location.hash = `order-card-${orderId}`;
              navigate(`/app/days/${dayId}#order-card-${orderId}`);
            }}
          />
        );
      case '/app/days':
        return (
          <DaysOrdersPage
            onSelectDay={(dayId) => navigate(`/app/days/${dayId}`)}
          />
        );
      case '/app/purchases':
        return <PurchaseBookPage viewLevel="months" onNavigate={(path) => navigate(path)} />;
      case '/app/messages':
        return <MessageCenterHomePage onNavigate={(section) => navigate(`/app/messages/${section}`)} />;
      case '/app/customers':
        return (
          <CustomersPage
            onSelectCustomer={(customerId) => navigate(`/app/customers/${customerId}`)}
            onSelectOrder={(dayId, orderId) => {
              window.location.hash = `order-card-${orderId}`;
              navigate(`/app/days/${dayId}#order-card-${orderId}`);
            }}
          />
        );
      case '/app/financials':
        return <FinancialsPage onNavigate={(path) => navigate(path)} />;
      case '/app/goals': {
        const isSuperAdmin = Boolean(userSession && String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN');
        const goalPagePermissions = new Set<string>(['goals:view', 'goals:requests:view', 'goals:manage', 'goals:approve']);
        const canViewGoals = isSuperAdmin || Boolean(userSession?.permissions?.some((permission) => goalPagePermissions.has(permission)));
        if (!userSession || !canViewGoals) return <UnauthorizedPage />;
        return <GoalsPage />;
      }
      case '/app/events': {
        const isSuperAdmin = Boolean(userSession && String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN');
        const canManageEvents = isSuperAdmin || Boolean(userSession?.permissions?.includes('admin:manage'));
        if (!userSession || !canManageEvents) return <UnauthorizedPage />;
        return <CustomerPortalEventsAdminPage />;
      }
      case '/app/notifications':
        return <NotificationsRequestsPage />;
      case '/app/customer-accounts':
        return <CustomerAccountNotificationsPanel />;
      case '/app/settings/whatsapp-recovery': {
        const canManageWhatsApp = Boolean(userSession && (
          String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN' ||
          userSession.permissions.includes('settings:manage')
        ));
        if (!userSession || !canManageWhatsApp) return <UnauthorizedPage />;
        return <WhatsAppRecoveryInboxPage onBack={() => navigate('/app/settings')} />;
      }
      case '/app/settings/sync': {
        const canViewSync = Boolean(userSession && (String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN' || userSession.permissions.includes('sync:manage') || userSession.permissions.includes('sync:view') || userSession.permissions.includes('settings:manage')));
        if (!userSession || !canViewSync) return <UnauthorizedPage />;
        const canManageRepair = Boolean(userSession && (String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN' || userSession.permissions.includes('settings:manage')));
        return <SyncSettingsPage canManageRepair={canManageRepair} onNavigate={(path) => navigate(path)} />;
      }
      case '/app/sync-repair':
      case (pathname.startsWith('/app/sync-repair/') ? pathname : '__no_sync_repair_day__'): {
        const canRepairSync = Boolean(userSession && (String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN' || userSession.permissions.includes('settings:manage')));
        if (!userSession || !canRepairSync) return <UnauthorizedPage />;
        const selectedDayId = pathname.startsWith('/app/sync-repair/') ? decodeURIComponent(pathname.slice('/app/sync-repair/'.length)) : undefined;
        return <SyncCenterPage mode="repair" canManageRepair onSelectDay={(dayId) => navigate(`/app/sync-repair/${encodeURIComponent(dayId)}`)} selectedDayId={selectedDayId} onBack={() => navigate(selectedDayId ? '/app/sync-repair' : '/app/settings/sync')} onOpenDay={(serverDayId, originalDayId) => navigate(`/app/days/${serverDayId}?syncRepair=1&repairDayId=${encodeURIComponent(originalDayId)}`)} />;
      }
      case '/app/sync/queue':
      case '/app/sync/diagnostics':
      case '/app/sync/actions': {
        const canViewSync = Boolean(userSession && (String(userSession.role || '').toUpperCase().replace(/\\s+/g, '_') === 'SUPER_ADMIN' || userSession.permissions.includes('sync:manage') || userSession.permissions.includes('sync:view') || userSession.permissions.includes('settings:manage')));
        if (!userSession || !canViewSync) return <UnauthorizedPage />;
        const view = pathname.endsWith('/diagnostics') ? 'diagnostics' : pathname.endsWith('/actions') ? 'actions' : 'queue';
        if (view === 'diagnostics' && String(userSession.role || '').toUpperCase().replace(/\\s+/g, '_') !== 'SUPER_ADMIN') return <UnauthorizedPage />;
        const canManageRepair = String(userSession.role || '').toUpperCase().replace(/\\s+/g, '_') === 'SUPER_ADMIN' || userSession.permissions.includes('settings:manage');
        return <SyncCenterPage mode="management" view={view} canManageRepair={canManageRepair} onNavigate={(path) => navigate(path)} />;
      }
      case '/app/sync': {
        const canViewSync = Boolean(userSession && (String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN' || userSession.permissions.includes('sync:manage') || userSession.permissions.includes('sync:view') || userSession.permissions.includes('settings:manage')));
        if (!userSession || !canViewSync) return <UnauthorizedPage />;
        const canManageRepair = Boolean(userSession && (String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN' || userSession.permissions.includes('settings:manage')));
        return <SyncCenterPage mode="management" canManageRepair={canManageRepair} onNavigate={(path) => navigate(path)} onOpenDay={(serverDayId, originalDayId) => navigate(`/app/days/${serverDayId}?syncRepair=1&repairDayId=${encodeURIComponent(originalDayId)}`)} />;
      }
      case '/app/settings':
        return <SettingsPage onNavigate={(path) => navigate(path)} onLogout={async (mode) => {
          const currentAuth = await authService.getSupabaseAuthSession();
          const identifier = currentAuth?.user?.email || userSession?.email || "";
          if (mode === "save") {
            if (!Capacitor.isNativePlatform()) throw new Error("SECURE_QUICK_LOGIN_NATIVE_ONLY");
            if (!currentAuth?.refresh_token || !currentAuth.user?.id || !identifier) {
              throw new Error("SECURE_QUICK_LOGIN_UNAVAILABLE");
            }
            await saveAdminQuickLoginToken(identifier, currentAuth.refresh_token, currentAuth.user.id);
          } else if (mode === "forget") {
            if (currentAuth?.user?.id) {
              await removeSavedAdminQuickLoginTokensForUser(currentAuth.user.id, identifier);
            }
            // Revoke the current server session before removing the local tokens.
            await authService.logout({ revokeCurrentSession: true });
          }
          await stopNativePushNotifications();
          if (mode !== "forget") await authService.logout();
          setIsAuthenticated(false);
          setUserSession(null);
          setIsSuspended(false);
          navigate("/login", true);
        }} />;
      case '/app/settings/order-transfer': {
        const isSuperAdmin = Boolean(userSession && String(userSession.role || '').toUpperCase().replaceAll(' ', '_') === 'SUPER_ADMIN');
        if (!userSession || !isSuperAdmin) return <UnauthorizedPage />;
        return <OrderCustomerTransferPage onBack={() => goBack('/app/settings')} />;
      }
      case '/app/settings/deep-customer-delete': {
        const isSuperAdmin = Boolean(userSession && String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN');
        if (!userSession || !isSuperAdmin) return <UnauthorizedPage />;
        const params = new URLSearchParams(parseRoute(currentPath).search);
        const initialCustomerId = params.get('customerId') || undefined;
        const initialCustomerName = params.get('customerName') || undefined;
        return <DeepCustomerDeletionPage
          initialCustomerId={initialCustomerId}
          initialCustomerName={initialCustomerName}
          onBack={() => initialCustomerId ? navigate('/app/customers', true) : goBack('/app/settings')}
        />;
      }
      case '/app/settings/deep-cleanup': {
        const isSuperAdmin = Boolean(userSession && String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN');
        if (!userSession || !isSuperAdmin) return <UnauthorizedPage />;
        return <DeepOrderCleanupPage onBack={() => goBack('/app/settings')} />;
      }
      case '/app/settings/renumber-day': {
        const canRenumber = Boolean(userSession && String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN') || Boolean(userSession?.permissions?.includes('orders:renumber-day'));
        if (!userSession || !canRenumber) return <UnauthorizedPage />;
        return <RenumberDayPage onBack={() => goBack('/app/settings')} />;
      }
      case '/app/settings/admins': {
        const isSuperAdmin = Boolean(userSession && String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN');
        const hasAdminManage = isSuperAdmin || Boolean(userSession?.permissions?.includes('admin:manage'));
        if (!userSession || !hasAdminManage) {
          return <UnauthorizedPage />;
        }
        return <AdminManagementPage />;
      }
      case '/app/settings/device-types': {
        const isSuperAdmin = Boolean(userSession && String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN');
        const hasDevicesManage = isSuperAdmin || Boolean(userSession?.permissions?.includes('devices:manage'));
        if (!userSession || !hasDevicesManage) {
          return <UnauthorizedPage />;
        }
        return <DeviceTypesPage />;
      }
      case '/app/settings/qr':
      case '/app/qr-design': {
        const isSuperAdmin = Boolean(userSession && String(userSession.role || '').toUpperCase().replace(/\s+/g, '_') === 'SUPER_ADMIN');
        const hasSettingsManage = isSuperAdmin || Boolean(userSession?.permissions?.includes('settings:manage'));
        if (!userSession || !hasSettingsManage) {
          return <UnauthorizedPage />;
        }
        return <QrDesignSettingsPage />;
      }
      default:
        return <NotFoundPage onGoHome={() => navigate('/app')} />;
    }
  };

  return (
    <ThemeProvider>
      <I18nProvider>
        <ToastProvider>
          <SyncOrderNumberNotice />
          {isAuthenticated && !bootError && <SarahFloatingAssistant userSession={userSession} currentPath={parseRoute(currentPath).pathname} onNavigate={(path) => navigate(path)} />}
          {isPublicPortalPath(parseRoute(currentPath).pathname) ? (
            <div className="public-portal-host min-h-screen">{renderContent()}</div>
          ) : isSuspended ? (
            <div className="min-h-screen bg-gray-50 dark:bg-gray-950 flex flex-col items-center justify-center p-6 text-center select-none animate-in fade-in duration-300">
              <div className="max-w-md w-full bg-white dark:bg-[#061f1c] rounded-3xl p-8 border border-gray-200 dark:border-red-950/40 shadow-xl space-y-6">
                <div className="w-16 h-16 rounded-2xl bg-red-50 dark:bg-red-950/30 flex items-center justify-center text-red-600 dark:text-red-400 mx-auto border border-red-100 dark:border-red-900/40">
                  <ShieldAlert className="w-8 h-8" />
                </div>
                <div className="space-y-2">
                  <h1 className="text-2xl font-bold tracking-tight text-gray-900 dark:text-[#daf1de]">
                    تم تجميد الحساب
                  </h1>
                  <p className="text-sm text-gray-500 dark:text-[#8eb698] leading-relaxed">
                    تم تعليق هذا الحساب من قِبل المشرف العام للمنظومة. يرجى تسجيل الخروج والاتصال بالإدارة للمزيد من التفاصيل.
                  </p>
                </div>
                <Button
                  type="button"
                  variant="primary"
                  onClick={async () => {
                    await stopNativePushNotifications();
                    await authService.logout();
                    setIsAuthenticated(false);
                    setUserSession(null);
                    setIsSuspended(false);
                    navigate('/login', true);
                  }}
                  className="w-full text-sm font-semibold h-11 bg-red-600 text-white border-red-600 hover:bg-red-700 cursor-pointer"
                >
                  تسجيل الخروج
                </Button>
              </div>
            </div>
          ) : isAuthenticated && !bootError && parseRoute(currentPath).pathname === '/app/sarah' ? (
            <div className="min-h-screen w-full bg-gray-50 dark:bg-gray-950">{renderContent()}</div>
          ) : isAuthenticated && !bootError && currentPath !== '/playground' ? (
            <AuthenticatedLayout
              currentPath={currentPath}
              userSession={userSession}
              onNavigate={(p) => navigate(p)}
            >
              {renderContent()}
            </AuthenticatedLayout>
          ) : (
            <div className="min-h-screen bg-gray-50 dark:bg-gray-950 flex flex-col">
              {isAuthenticated && !bootError && (
                <div className="bg-indigo-600 text-white text-xs py-1 px-4 text-center flex justify-between items-center">
                  <span>وضع المعاينة الهندسية للمنظومة</span>
                  <Button variant="outline" size="sm" className="bg-white/10 text-white border-white/20 text-xs h-7" onClick={() => navigate('/playground')}>
                    فتح مختبر التصميم (Playground)
                  </Button>
                </div>
              )}
              <div className="flex-1">{renderContent()}</div>
            </div>
          )}
        </ToastProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}
