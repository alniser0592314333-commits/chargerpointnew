import { StrictMode } from 'react';
import { registerSW } from 'virtual:pwa-register';
import { createRoot } from 'react-dom/client';
import './index.css';
import { getPortalHostRedirect, isCustomerPortalPath } from './services/publicPortalOrigin';

const appVariant = import.meta.env.VITE_APP_VARIANT;

// Keep the web PWA current without interrupting an active admin operation.
// New workers are downloaded in the background. Activation/reload is deferred
// until the document is backgrounded, so an open form is not discarded.
if (appVariant === 'web' && 'serviceWorker' in navigator) {
  const PENDING_UPDATE_KEY = 'chargerpoint:pwa-update-pending';
  let updateSW: (reloadPage?: boolean) => Promise<void> = async () => undefined;
  let reloadScheduled = false;

  const activateWhenBackgrounded = () => {
    if (!updateSW || reloadScheduled || document.visibilityState !== 'hidden') return;
    reloadScheduled = true;
    window.setTimeout(() => {
      if (document.visibilityState === 'hidden') {
        void updateSW?.(true);
      } else {
        reloadScheduled = false;
      }
    }, 5000);
  };

  updateSW = registerSW({
    immediate: true,
    onNeedRefresh() {
      try {
        window.localStorage.setItem(PENDING_UPDATE_KEY, '1');
      } catch {
        // Storage may be unavailable; the waiting worker will be detected again.
      }
      activateWhenBackgrounded();
    },
    onRegisteredSW(_swUrl: string, registration?: ServiceWorkerRegistration) {
      if (!registration) return;
      // Check at launch and periodically while the app remains open.
      void registration.update().catch((error: unknown) =>
        console.warn('PWA update check failed; current app remains available.', error),
      );
      window.setInterval(() => {
        void registration.update().catch((error: unknown) =>
          console.warn('PWA periodic update check failed.', error),
        );
      }, 60_000);
    },
  });

  // If an update was discovered during the previous session, apply it before
  // the next foreground use instead of asking the user to restart manually.
  try {
    if (window.localStorage.getItem(PENDING_UPDATE_KEY) === '1') {
      window.localStorage.removeItem(PENDING_UPDATE_KEY);
      void updateSW(true);
    }
  } catch {
    // Registration/update continues without local storage.
  }

  document.addEventListener('visibilitychange', activateWhenBackgrounded);
}

const root = createRoot(document.getElementById('root')!);
const pathnameAtEntry = window.location.pathname;
const hostname = window.location.hostname.toLowerCase();
const isCustomerHost = hostname === 'www.monther.work' || hostname === 'monther.work';
const isAdminHost = hostname === 'admin.monther.work';
const isApiPath = pathnameAtEntry === '/api' || pathnameAtEntry.startsWith('/api/');
const hostRedirect = isApiPath ? null : getPortalHostRedirect({
  hostname,
  pathname: pathnameAtEntry,
  search: window.location.search,
  hash: window.location.hash,
});

if (isAdminHost && pathnameAtEntry === '/') {
  // Force a fresh request to the admin entry route instead of relying on
  // history-only navigation at the shared root, which can preserve a stale PWA shell.
  window.location.replace('/app' + window.location.search + window.location.hash);
  root.render(<main role="status" style={{ minHeight: '100vh' }} />);
} else if (isCustomerHost && pathnameAtEntry === '/') {
  window.location.replace('/public/about' + window.location.search + window.location.hash);
  root.render(<main role="status" style={{ minHeight: '100vh' }} />);
} else if (isApiPath) {
  // Fail closed if a hosting or service-worker misconfiguration ever serves
  // index.html for an API URL: API paths must never mount either application.
  root.render(<main role="status" style={{ minHeight: '100vh' }} />);
} else if (hostRedirect) {
  // Never mount the wrong app: legacy admin URLs move to the admin origin,
  // and public capability URLs move to the customer origin.
  window.location.replace(hostRedirect);
  root.render(<main role="status" style={{ minHeight: '100vh' }} />);
} else {
let pathname = window.location.pathname;

// Production roots are selected by hostname. The admin PWA starts at /app;
// the customer web portal starts at /public/about.
if (pathname === '/') {
  const startPath = appVariant === 'admin' || isAdminHost ? '/app' : '/public/about';
  window.history.replaceState({ path: startPath }, '', startPath + window.location.search + window.location.hash);
  pathname = startPath;
}
const isCustomerPortalRoute = isCustomerPortalPath(pathname);
const isPublicPortalRoute = appVariant !== 'admin' && isCustomerPortalRoute;

const prepareCustomerIdentity = (preserveWebPwa = false) => {
  document.title = 'نقطة الشحن';
  const description = document.querySelector('meta[name="description"]');
  description?.setAttribute('content', 'بوابة آمنة لعرض تفاصيل الطلب وإرسال إشعار الدفع.');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', '#082622');
  // Native APK shells manage their own installation identity. The public web
  // customer portal keeps its manifest so it remains independently installable.
  if (!preserveWebPwa) {
    document.querySelector('link[rel="manifest"]')?.remove();
    document.querySelector('link[rel="apple-touch-icon"]')?.remove();
    document.querySelector('meta[name="apple-mobile-web-app-capable"]')?.remove();
    document.querySelector('meta[name="mobile-web-app-capable"]')?.remove();
    document.querySelector('meta[name="apple-mobile-web-app-title"]')?.remove();
  }
  document.documentElement.classList.remove('dark');
  document.documentElement.classList.add('light');
  document.documentElement.lang = 'ar';
  document.documentElement.dir = 'rtl';
};

// Customer APK: its only application entry is the customer portal.
if (appVariant === 'customer') {
  if (pathname === '/app' || pathname === '/login') {
    window.history.replaceState({ path: '/public/about' }, '', '/public/about');
  }
  prepareCustomerIdentity();
  void import('./PublicPortalApp')
    .then(({ default: PublicPortalApp }) => {
      root.render(<StrictMode><PublicPortalApp /></StrictMode>);
    })
    .catch((error) => console.error('Customer portal failed to load.', error));
  void import('./services/nativePushNotifications')
    .then(({ initializeNativePushNotificationListeners }) =>
      initializeNativePushNotificationListeners('customer', document.documentElement.lang))
    .catch((error) => console.warn('Customer push initialization failed; portal remains available.', error));
} else if (isPublicPortalRoute) {
  // Public customer routes are a first-class installable PWA on the customer origin.
  prepareCustomerIdentity(true);
  void import('./services/pwaInstallService').then(({ initializePWAInstallCapture }) => {
    initializePWAInstallCapture();
  });
  void import('./PublicPortalApp').then(({ default: PublicPortalApp }) => {
    root.render(<StrictMode><PublicPortalApp /></StrictMode>);
  }).catch((error) => console.error('Public customer portal failed to load.', error));
} else {
  // The admin PWA is served from admin.monther.work; customer links never
  // mount the administrator bundle.
  void import('./services/pwaInstallService').then(({ initializePWAInstallCapture }) => {
    initializePWAInstallCapture();
  });
  if (appVariant === 'admin') {
    void import('./App.tsx')
      .then(async ({ default: App }) => {
        const { AppVersionGate } = await import('./components/customer/CustomerAppVersionGate');
        root.render(<StrictMode><AppVersionGate channel="admin"><App /></AppVersionGate></StrictMode>);
      })
      .catch((error) => console.error('Admin app failed to load.', error));
    void import('./services/nativePushNotifications')
      .then(({ initializeNativePushNotificationListeners }) =>
        initializeNativePushNotificationListeners('admin', document.documentElement.lang))
      .catch((error) => console.warn('Admin push initialization failed; app remains available.', error));
  } else {
    void import('./App.tsx')
      .then(({ default: App }) => {
        root.render(<StrictMode><App /></StrictMode>);
      })
      .catch((error) => console.error('App failed to load.', error));
  }
}

}
