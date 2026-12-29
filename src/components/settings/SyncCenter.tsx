import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { clearTransientBinCredential, isBinRequiredOutboxCommand, isPaymentProofRequiredOutboxCommand, isPaymentOutboxCommandType, setTransientBinCredential } from '../../infrastructure/sync/binAuthorization';
import { SyncRepairPanel } from './SyncRepairPanel';
import { useI18n } from '../../i18n/i18nContext';
import { useToast } from '../ui/Toast';
import { Button } from '../ui/Button';
import { Modal } from '../ui/Modal';
import { localDb, OutboxRecord, SyncHistoryRecord } from '../../infrastructure/localDb/localDb';
import { isRetryableOutboxError, syncEventEmitter } from '../../infrastructure/sync/syncEngine';
import { globalSyncBridge } from '../../infrastructure/sync/syncBridge';
import { assessCustomerCreateRecovery, getOldestFirstSafeRetryCommands, isIsoBusinessDate, isMissingBusinessDayRecoveryItem, isPaymentReconciliationCandidate, reconcileAlreadyAppliedPayment } from '../../infrastructure/sync/syncRecovery';
import { downloadSyncFailureBundle } from '../../infrastructure/sync/syncDiagnosticExport';
import { clearSyncDiagnosticJournal } from '../../infrastructure/sync/syncDiagnosticJournal';
import { authService } from '../../services/auth/authService';
import { invokeSupabaseRpc } from '../../services/supabase/client';
import { getLocalBusinessDateStr } from '../../utils/dateFormatter';
import { reconcileAcceptedBusinessDay, restoreMissingBusinessDay } from '../pages/dayOrdersStore';
import {
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Clock,
  Lock,
  ShieldAlert,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  Activity,
  Terminal,
  Trash2,
  ExternalLink,
  Users,
  Calendar,
  Layers,
  Search,
  Filter,
  Info,
  Sliders,
  Sparkles,
  Unlock,
  Play,
  Download,
} from 'lucide-react';

export type MainSyncState =
  | 'SYNCED'
  | 'SYNCING'
  | 'PENDING'
  | 'BLOCKED'
  | 'FAILED'
  | 'OFFLINE'
  | 'AUTH_REQUIRED';

// Session start timestamp helper
const getSessionStartTime = (): number => {
  if (typeof window !== 'undefined' && window.sessionStorage) {
    let stored = window.sessionStorage.getItem('app_session_start_time');
    if (!stored) {
      stored = String(Date.now());
      window.sessionStorage.setItem('app_session_start_time', stored);
    }
    return Number(stored);
  }
  return Date.now();
};

const redactAuthorizationSecretsForSyncCenter = (payload: unknown): Record<string, unknown> => {
  const safe = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? { ...(payload as Record<string, unknown>) }
    : {};
  for (const key of ['bin', 'adminBin', 'admin_bin', 'BIN', 'ADMIN_BIN', 'AdminBin', 'deferBinVerification', 'offlinePendingApproval']) {
    delete safe[key];
  }
  return safe;
};

const transitionOutboxToPending = async (item: OutboxRecord): Promise<OutboxRecord> => {
  const now = new Date().toISOString();
  const preservedPaymentAbsenceProof = isPaymentOutboxCommandType(item.commandType) &&
    /^PAYMENT_ABSENCE_VERIFIED:/i.test(String(item.lastError || ''));
  const nextItem: OutboxRecord = {
    ...item,
    status: 'pending',
    lastError: preservedPaymentAbsenceProof ? item.lastError : undefined,
    nextRetryAt: undefined,
  };
  const previousHistory = await localDb.getHistoryByCommandId(item.commandId);
  const nextHistory: SyncHistoryRecord = previousHistory
    ? {
        ...previousHistory,
        state: 'PENDING',
        errorClass: undefined,
        errorMessage: preservedPaymentAbsenceProof ? item.lastError : undefined,
        errorDetails: undefined,
        errorHint: undefined,
        failureStage: undefined,
        retryEligible: undefined,
        nextRetryAt: undefined,
        updatedAt: now,
      }
    : {
        historyId: item.commandId,
        commandId: item.commandId,
        groupId: item.groupId,
        commandType: item.commandType,
        entityType: item.aggregateType,
        entityId: item.aggregateId,
        state: 'PENDING',
        createdAt: item.createdAt || now,
        updatedAt: now,
        attemptCount: Number(item.retryCount) || 0,
        dependencyCommandId: item.dependencyCommandId,
        dependencyCommandIds: item.dependencyCommandIds,
        dependencies: item.dependencies,
        priority: item.priority,
      };
  await localDb.runTransaction(['outbox', 'syncHistory'], 'readwrite', (tx) => {
    localDb.saveOutboxWithTx(tx, nextItem);
    localDb.saveHistoryWithTx(tx, nextHistory);
  });
  syncEventEmitter.emit({
    type: 'command_status_changed',
    commandId: item.commandId,
    groupId: item.groupId,
    newState: 'PENDING',
    timestamp: now,
  });
  return nextItem;
};

export const SyncCenter: React.FC = () => {
  const { locale, isRTL } = useI18n();
  const { showToast } = useToast();

  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [outboxRecords, setOutboxRecords] = useState<OutboxRecord[]>([]);
  const [historyRecords, setHistoryRecords] = useState<SyncHistoryRecord[]>([]);
  const [lastPulledAt, setLastPulledAt] = useState<string | null>(null);
  const [isSuperAdmin, setIsSuperAdmin] = useState<boolean>(false);
  const [activeAdminId, setActiveAdminId] = useState<string>('');

  // Modal & Tab States
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<'SESSION' | 'DIAGNOSTICS'>('SESSION');
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(null);
  const [sessionFilter, setSessionFilter] = useState<'ALL' | 'SYNCED' | 'PENDING' | 'BLOCKED' | 'FAILED'>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [selectedBinCommandIds, setSelectedBinCommandIds] = useState<string[]>([]);
  const [isBinModalOpen, setIsBinModalOpen] = useState<boolean>(false);
  const [binInput, setBinInput] = useState<string>('');
  const repairInProgressRef = useRef(false);

  const sessionStartTime = useMemo(() => getSessionStartTime(), []);
  const missingDayGroups = useMemo(() => {
    const groups = new Map<string, OutboxRecord[]>();
    for (const item of outboxRecords) {
      if (!activeAdminId || item.actorAdminId !== activeAdminId || !isMissingBusinessDayRecoveryItem(item)) continue;
      const payload = (item.payload || {}) as any;
      const dayId = String(payload.dayId || payload.day_id || payload.businessDayId || payload.business_day_id || '');
      if (dayId) groups.set(dayId, [...(groups.get(dayId) || []), item]);
    }
    return Array.from(groups.entries()).map(([dayId, commands]) => ({ dayId, commands }));
  }, [outboxRecords, activeAdminId]);

  // Load active session to determine Super Admin diagnostic authorization
  useEffect(() => {
    authService.getCurrentSession().then((s) => {
      setIsSuperAdmin(s?.role === 'SUPER_ADMIN' || Boolean((s as any)?.isSuperAdmin));
      setActiveAdminId(String((s as any)?.userId ?? (s as any)?.id ?? ''));
    });
  }, []);

  // Monitor network connectivity
  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline);
      window.addEventListener('offline', handleOffline);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('offline', handleOffline);
      }
    };
  }, []);

  // Fetch sync records & status from localDb
  const refreshSyncData = useCallback(async () => {
    try {
      const [outbox, history, syncState] = await Promise.all([
        localDb.listOutbox(),
        localDb.listHistory(),
        localDb.getSyncState('global'),
      ]);

      setOutboxRecords(outbox);

      // Sort history newest first
      const sortedHist = [...history].sort(
        (a, b) =>
          new Date(b.updatedAt || b.createdAt || 0).getTime() -
          new Date(a.updatedAt || a.createdAt || 0).getTime()
      );
      setHistoryRecords(sortedHist);

      if (syncState?.lastPulledAt) {
        setLastPulledAt(syncState.lastPulledAt);
      }
    } catch (err) {
      console.warn('SyncCenter failed to load sync data:', err);
    }
  }, []);

  // Initial load and reactive subscription to syncEventEmitter
  useEffect(() => {
    refreshSyncData();

    const unsubscribe = syncEventEmitter.subscribe((evt) => {
      if (evt.type === 'sync_started') {
        setIsSyncing(true);
      } else if (evt.type === 'sync_finished') {
        setIsSyncing(false);
        refreshSyncData();
      } else {
        refreshSyncData();
      }
    });

    return () => {
      unsubscribe();
    };
  }, [refreshSyncData]);

  // All counts and recovery affordances are scoped to the authenticated account.
  const ownedOutboxRecords = useMemo(
    () => outboxRecords.filter(item => Boolean(activeAdminId) && item.actorAdminId === activeAdminId),
    [outboxRecords, activeAdminId]
  );
  const ownedHistoryRecords = useMemo(() => {
    const ownedCommandIds = new Set(ownedOutboxRecords.map(item => item.commandId));
    return historyRecords.filter(item => ownedCommandIds.has(item.commandId));
  }, [historyRecords, ownedOutboxRecords]);

  // Derived Metrics
  const pendingCount = ownedOutboxRecords.filter(
    (i) => i.status === 'pending' || i.status === 'syncing' || i.status === 'READY'
  ).length;

  const reconciliationRequiredCount = ownedOutboxRecords.filter(
    item => item.status === 'PENDING_RECONCILIATION'
  ).length;

  const unassignedOutboxCount = outboxRecords.filter(
    item => !String(item.actorAdminId || '').trim()
  ).length;

  const blockedCount = ownedOutboxRecords.filter((i) => i.status === 'blocked').length;

  const activeHistoryByCommand = new Map(historyRecords.map(history => [history.commandId, history]));
  const activeFailedCount = ownedOutboxRecords.filter(
    (item) => isPaymentProofRequiredOutboxCommand(item, activeHistoryByCommand.get(item.commandId)?.attemptCount) ||
      isPaymentReconciliationCandidate(item, activeHistoryByCommand.get(item.commandId)?.attemptCount) ||
      ((item.status === 'rejected' || item.status === 'conflict') && !isMissingBusinessDayRecoveryItem(item))
  ).length;

  const failedCount = activeFailedCount;
  const safeRetryCount = ownedOutboxRecords.filter(
    (item) => item.status === 'rejected' && !isPaymentOutboxCommandType(item.commandType) &&
      isRetryableOutboxError(item.lastError) &&
      !isMissingBusinessDayRecoveryItem(item) &&
      !isBinRequiredOutboxCommand(item)
  ).length;
  const missingDayRecoveryCount = ownedOutboxRecords.filter(item => isMissingBusinessDayRecoveryItem(item)).length;

  // Includes legacy payment commands rejected by the server without a BIN.
  const binRequiredItems = useMemo(
    () => ownedOutboxRecords.filter(item => {
      if (item.status === 'accepted' || item.status === 'syncing' || !isBinRequiredOutboxCommand(item)) return false;
      const paymentProofPending = isPaymentOutboxCommandType(item.commandType) &&
        isPaymentReconciliationCandidate(item, activeHistoryByCommand.get(item.commandId)?.attemptCount) &&
        !/^PAYMENT_ABSENCE_VERIFIED:/i.test(String(item.lastError || ''));
      return !paymentProofPending;
    }),
    [ownedOutboxRecords, activeHistoryByCommand]
  );
  const binRequiredCount = binRequiredItems.length;

  // Determine Primary Sync State
  const deriveMainState = (): MainSyncState => {
    if (!isOnline) return 'OFFLINE';
    if (isSyncing) return 'SYNCING';
    if (blockedCount > 0 || missingDayRecoveryCount > 0 || reconciliationRequiredCount > 0 || unassignedOutboxCount > 0) return 'BLOCKED';
    if (activeFailedCount > 0) return 'FAILED';
    if (pendingCount > 0) {
      const sortedHistory = [...ownedHistoryRecords].sort(
        (a, b) =>
          new Date(b.updatedAt || b.createdAt || 0).getTime() -
          new Date(a.updatedAt || a.createdAt || 0).getTime()
      );
      const latestFailed = sortedHistory[0];
      if (
        latestFailed?.errorClass === 'AUTHENTICATION' ||
        latestFailed?.errorClass === 'AUTHORIZATION'
      ) {
        return 'AUTH_REQUIRED';
      }
      return 'PENDING';
    }

    return 'SYNCED';
  };

  const currentState = deriveMainState();

  // Export a read-only diagnostic snapshot for support. This never retries or mutates queued commands.
  const handleExportDiagnostics = async () => {
    try {
      const result = await downloadSyncFailureBundle();
      showToast(
        locale === 'ar'
          ? `تم تجهيز ملف التشخيص: ${result.filename} — فاشلة: ${result.failed}، معلّقة: ${result.pending}`
          : `Diagnostic ZIP created: ${result.filename} — failed: ${result.failed}, pending: ${result.pending}`,
        'success'
      );
    } catch (err: any) {
      console.error('Failed to export sync diagnostic bundle:', err);
      showToast(
        err?.message || (locale === 'ar' ? 'تعذر إنشاء ملف تشخيص المزامنة' : 'Could not create sync diagnostic bundle'),
        'error'
      );
    }
  };

  // Handle Manual Sync
  const handleManualSync = async () => {
    try {
      setIsSyncing(true);
      await globalSyncBridge.requestManualSync();
      showToast(
        locale === 'ar' ? 'تمت المزامنة بنجاح مع الخادم' : 'Sync completed successfully with server',
        'success'
      );
    } catch (err: any) {
      if (err?.message?.includes('already in progress')) {
        setIsSyncing(true);
      } else {
        console.error('Manual sync error:', err);
        showToast(
          err.message || (locale === 'ar' ? 'تعذر استكمال المزامنة' : 'Sync cycle encountered an error'),
          'error'
        );
      }
    } finally {
      await refreshSyncData();
      setIsSyncing(false);
    }
  };

  const readAuthoritativeBusinessDays = async (): Promise<any[]> => {
    const unwrap = (value: any) => Array.isArray(value) ? value[0] : value;
    const { data: manifestData, error: manifestError } = await invokeSupabaseRpc<any>('begin_sync_bootstrap', {});
    if (manifestError) throw new Error('تعذر قراءة الأيام من قاعدة البيانات الأصلية.');
    const manifest = unwrap(manifestData);
    if (Number(manifest?.schema_version) !== 2 || typeof manifest?.admin_id !== 'string' || !manifest.admin_id) {
      throw new Error('استجابة قاعدة البيانات الأصلية غير صالحة.');
    }
    const session = await authService.getCurrentSession();
    const activeAdminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
    if (!activeAdminId || activeAdminId !== manifest.admin_id) {
      throw new Error('هوية الحساب لا تطابق قاعدة البيانات الأصلية؛ أوقفنا الاستعادة حمايةً للبيانات.');
    }
    const rows: any[] = [];
    let cursor: string | null = null;
    for (let pageNo = 0; pageNo < 10000; pageNo++) {
      const { data, error } = await invokeSupabaseRpc<any>('read_sync_bootstrap_page', {
        p_entity_type: 'business_days', p_after_id: cursor, p_limit: 500,
      });
      if (error) throw new Error('تعذرت قراءة الأيام من قاعدة البيانات الأصلية.');
      const page = unwrap(data);
      if (!page || page.entity_type !== 'business_days' || !Array.isArray(page.rows) || typeof page.has_more !== 'boolean') {
        throw new Error('استجابة الأيام من قاعدة البيانات الأصلية غير مكتملة.');
      }
      rows.push(...page.rows);
      if (!page.has_more) return rows;
      const next = typeof page.next_cursor === 'string' ? page.next_cursor : null;
      if (!next || next === cursor || page.rows.length !== 500) throw new Error('توقف ترقيم صفحات الأيام بشكل غير آمن.');
      cursor = next;
    }
    throw new Error('تجاوزت قراءة الأيام الحد الآمن للصفحات.');
  };


  const readAuthoritativeCustomers = async (): Promise<any[]> => {
    const unwrap = (value: any) => Array.isArray(value) ? value[0] : value;
    const { data: manifestData, error: manifestError } = await invokeSupabaseRpc<any>('begin_sync_bootstrap', {});
    if (manifestError) throw new Error('تعذر التحقق من العملاء على قاعدة البيانات الأصلية؛ أوقفنا إعادة إنشاء العملاء.');
    const manifest = unwrap(manifestData);
    if (Number(manifest?.schema_version) !== 2 || typeof manifest?.admin_id !== 'string' || !manifest.admin_id) {
      throw new Error('استجابة تعريف الحساب من قاعدة البيانات الأصلية غير صالحة.');
    }
    const session = await authService.getCurrentSession();
    const activeAdminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
    if (!activeAdminId || activeAdminId !== manifest.admin_id) {
      throw new Error('هوية الحساب لا تطابق قاعدة البيانات الأصلية؛ أوقفنا فحص العملاء.');
    }

    const rows: any[] = [];
    let cursor: string | null = null;
    for (let pageNo = 0; pageNo < 10000; pageNo++) {
      const { data, error } = await invokeSupabaseRpc<any>('read_sync_bootstrap_page', {
        p_entity_type: 'customers', p_after_id: cursor, p_limit: 500,
      });
      if (error) throw new Error('تعذرت قراءة العملاء من قاعدة البيانات الأصلية؛ لم نعد إرسال أوامر إنشاء العملاء.');
      const page = unwrap(data);
      if (!page || page.entity_type !== 'customers' || !Array.isArray(page.rows) || typeof page.has_more !== 'boolean') {
        throw new Error('استجابة العملاء من قاعدة البيانات الأصلية غير مكتملة.');
      }
      rows.push(...page.rows);
      if (!page.has_more) return rows;
      const next = typeof page.next_cursor === 'string' ? page.next_cursor : null;
      if (!next || next === cursor || page.rows.length !== 500) {
        throw new Error('توقف ترقيم صفحات العملاء بشكل غير آمن؛ لم نعد إرسال أوامر إنشاء العملاء.');
      }
      cursor = next;
    }
    throw new Error('تجاوز فحص العملاء الحد الآمن للصفحات.');
  };

  const markCustomerCreateForManualReview = async (
    item: OutboxRecord,
    reason: string,
    matchedCustomerIds: string[] = []
  ) => {
    const session = await authService.getCurrentSession();
    const activeAdminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
    if (!activeAdminId || activeAdminId !== item.actorAdminId) {
      throw new Error('ACCOUNT_CHANGED_DURING_CUSTOMER_RECOVERY');
    }
    const latest = (await localDb.listOutbox()).find(command => command.commandId === item.commandId);
    if (!latest || latest.actorAdminId !== activeAdminId || latest.status !== 'rejected') return;
    const now = new Date().toISOString();
    const nextError = 'CUSTOMER_RECOVERY_REVIEW_REQUIRED: ' + reason +
      (matchedCustomerIds.length ? ' (matching server record(s): ' + matchedCustomerIds.join(', ') + ')' : '');
    const nextItem: OutboxRecord = { ...latest, status: 'conflict', lastError: nextError, nextRetryAt: undefined };
    const history = await localDb.getHistoryByCommandId(item.commandId);
    const writeSession = await authService.getCurrentSession();
    const writeAdminId = String((writeSession as any)?.userId ?? (writeSession as any)?.id ?? '');
    if (writeAdminId !== activeAdminId) throw new Error('ACCOUNT_CHANGED_DURING_CUSTOMER_RECOVERY');
    await localDb.runTransaction(['outbox', 'syncHistory'], 'readwrite', tx => {
      localDb.saveOutboxWithTx(tx, nextItem);
      if (history) {
        localDb.saveHistoryWithTx(tx, {
          ...history,
          state: 'CONFLICT',
          errorClass: 'CONFLICT',
          errorMessage: nextError,
          errorDetails: 'Customer creation was held because the authoritative server snapshot could not prove that this customer is new.',
          failureStage: 'REMOTE_EXECUTION',
          retryEligible: false,
          updatedAt: now,
        });
      }
    });
    syncEventEmitter.emit({
      type: 'command_status_changed',
      commandId: item.commandId,
      groupId: item.groupId,
      newState: 'CONFLICT',
      error: nextError,
      timestamp: now,
    });
  };

  const handleRecoverMissingBusinessDay = async (oldDayId: string) => {
    if (!isOnline || isSyncing) {
      showToast(locale === 'ar' ? 'يلزم الاتصال بالإنترنت لإصلاح ربط اليوم.' : 'An internet connection is required to recover the day.', 'error');
      return;
    }
    const currentSession = await authService.getCurrentSession();
    const currentAdminId = String((currentSession as any)?.userId ?? (currentSession as any)?.id ?? '');
    if (!currentAdminId) {
      showToast(locale === 'ar' ? 'تعذر التحقق من الحساب الحالي؛ لم نغيّر أي عملية.' : 'Could not verify the active account; no commands were changed.', 'error');
      return;
    }
    setActiveAdminId(currentAdminId);
    const commands = await localDb.listOutbox();
    const affected = commands.filter((item) => {
      const payload = (item.payload || {}) as any;
      return item.actorAdminId === currentAdminId &&
        item.commandType === 'CREATE_ORDER' &&
        !['accepted', 'syncing', 'conflict'].includes(item.status) &&
        (item.status !== 'rejected' || isMissingBusinessDayRecoveryItem(item)) &&
        String(payload.dayId || payload.day_id || payload.businessDayId || payload.business_day_id || '') === oldDayId;
    });
    if (affected.length === 0) {
      showToast(locale === 'ar' ? 'لم نعد نجد طلبات معلقة مرتبطة بهذا اليوم.' : 'No queued orders reference this missing day.', 'info');
      await refreshSyncData();
      return;
    }
    const firstPayload = (affected[0].payload || {}) as any;
    const localDay = await localDb.get('businessDays', oldDayId) as any;
    const existingDayCreator = commands.find((item) => {
      if (item.commandType !== 'OPEN_DAY' && item.commandType !== 'CREATE_BUSINESS_DAY') return false;
      const payload = (item.payload || {}) as any;
      const creatorDayId = String(payload.id || payload.businessDayId || payload.business_day_id || item.aggregateId || '');
      return item.actorAdminId === currentAdminId && creatorDayId === oldDayId;
    });
    const creatorPayload = (existingDayCreator?.payload || {}) as any;
    const explicitDate = String(
      firstPayload.businessDate || firstPayload.business_date || firstPayload.date ||
      localDay?.businessDate || localDay?.business_date ||
      creatorPayload.businessDate || creatorPayload.business_date || ''
    );
    const createdAt = String(
      firstPayload.createdAt || firstPayload.created_at ||
      localDay?.createdAt || localDay?.created_at ||
      creatorPayload.createdAt || creatorPayload.created_at || ''
    );
    let businessDate = isIsoBusinessDate(explicitDate)
      ? explicitDate
      : !explicitDate && createdAt && Number.isFinite(Date.parse(createdAt))
        ? getLocalBusinessDateStr(new Date(createdAt)) : '';
    if (!isIsoBusinessDate(businessDate)) {
      const manualDate = window.prompt(locale === 'ar'
        ? 'لم نستطع تحديد التاريخ تلقائياً. أدخل تاريخ اليوم الأصلي بصيغة YYYY-MM-DD:'
        : 'The date could not be inferred. Enter the original business date as YYYY-MM-DD:');
      if (!manualDate || !isIsoBusinessDate(manualDate.trim())) {
        showToast(locale === 'ar' ? 'التاريخ غير صحيح؛ استخدم تاريخاً فعلياً بصيغة YYYY-MM-DD.' : 'Invalid calendar date. Enter a real date in YYYY-MM-DD format.', 'error');
        return;
      }
      businessDate = manualDate.trim();
    }
    setIsSyncing(true);
    try {
      const remoteDays = await readAuthoritativeBusinessDays();
      const latestSession = await authService.getCurrentSession();
      if (String((latestSession as any)?.userId ?? (latestSession as any)?.id ?? '') !== currentAdminId) {
        throw new Error('ACCOUNT_CHANGED_DURING_BUSINESS_DAY_RECOVERY');
      }
      const originalRemoteDay = remoteDays.find((day) => String(day.id) === oldDayId);
      const originalRemoteDayClosed = Boolean(
        originalRemoteDay && (
          originalRemoteDay.is_closed ?? originalRemoteDay.isClosed ??
          String(originalRemoteDay.status || '').toUpperCase() === 'CLOSED'
        )
      );
      const matchingRemoteDay = remoteDays.find((day) =>
        String(day.business_date || day.businessDate || '') === businessDate
      );
      const matchingRemoteDayClosed = Boolean(
        matchingRemoteDay && (
          matchingRemoteDay.is_closed ?? matchingRemoteDay.isClosed ??
          String(matchingRemoteDay.status || '').toUpperCase() === 'CLOSED'
        )
      );
      const creatorBusinessDate = String(
        creatorPayload.businessDate || creatorPayload.business_date || creatorPayload.date || ''
      );

      if (
        existingDayCreator &&
        existingDayCreator.status === 'rejected' &&
        isRetryableOutboxError(existingDayCreator.lastError) &&
        (!isIsoBusinessDate(creatorBusinessDate) || creatorBusinessDate !== businessDate)
      ) {
        showToast(
          locale === 'ar'
            ? 'تاريخ أمر فتح اليوم الأصلي لا يطابق تاريخ الطلبات المرتبطة. أوقفنا الاستعادة ولم نعد إرسال أي أمر.'
            : 'The original day-opening command date does not match the affected orders. Recovery stopped without replaying any command.',
          'error'
        );
        return;
      }

      // A legacy transport failure may have left the original OPEN_DAY rejected.
      // Retry that exact command ID and payload; the canonical RPC's idempotency
      // contract returns its prior result or safely executes it once if absent.
      // Never manufacture a second day-creation command while the original exists.
      if (
        existingDayCreator &&
        existingDayCreator.status === 'rejected' &&
        isRetryableOutboxError(existingDayCreator.lastError) &&
        !originalRemoteDayClosed &&
        !matchingRemoteDayClosed
      ) {
        await transitionOutboxToPending(existingDayCreator);
        await refreshSyncData();
        showToast(
          locale === 'ar'
            ? 'وجدت أمر فتح اليوم الأصلي المتعثر. أعدنا نفس الأمر بمعرّفه وبياناته الأصلية، وسيعالج محرك المزامنة الطلبات التابعة بعد تأكيد الخادم.'
            : 'Found the original failed day-opening command. Retrying the same command ID and payload; dependent orders will resume after server confirmation.',
          'info'
        );
        await globalSyncBridge.requestManualSync();
        return;
      }

      if (originalRemoteDay) {
        const originalDayClosed = Boolean(originalRemoteDay.is_closed ?? originalRemoteDay.isClosed ?? String(originalRemoteDay.status || '').toUpperCase() === 'CLOSED');
        const originalRemoteDate = String(originalRemoteDay.business_date || originalRemoteDay.businessDate || '');
        if (originalRemoteDate !== businessDate) {
          throw new Error('ORIGINAL_BUSINESS_DAY_DATE_MISMATCH');
        }
        if (originalDayClosed) {
          showToast(locale === 'ar'
            ? 'اليوم الأصلي موجود على الخادم لكنه مغلق، وليس محذوفاً. لم نغيّر الطلبات؛ افتح اليوم من إعدادات الأيام ثم أعد المزامنة.'
            : 'The original day still exists on the server but is closed, not deleted. No orders were changed; reopen the day in settings before syncing.', 'error');
          return;
        }

        // The authoritative read confirms that the original parent already exists.
        // Reconcile the local order chain against that exact server ID; do not
        // create another OPEN_DAY or alter independent payment commands.
        const snapshotTimestamp = new Date().toISOString();
        const authoritativeDay = {
          id: oldDayId,
          businessDate: originalRemoteDate,
          displayNumber: originalRemoteDay.display_number ?? originalRemoteDay.displayNumber,
          status: String(originalRemoteDay.status || 'OPEN').toUpperCase(),
          isClosed: false,
          openedAt: originalRemoteDay.opened_at ?? originalRemoteDay.openedAt,
          closedAt: originalRemoteDay.closed_at ?? originalRemoteDay.closedAt,
          closedBy: originalRemoteDay.closed_by ?? originalRemoteDay.closedBy,
          createdAt: String(originalRemoteDay.created_at || originalRemoteDay.createdAt || snapshotTimestamp),
          updatedAt: String(originalRemoteDay.updated_at || originalRemoteDay.updatedAt || snapshotTimestamp),
          version: Number(originalRemoteDay.version || 1),
        };
        await reconcileAcceptedBusinessDay({
          commandId: '',
          commandType: 'OPEN_DAY',
          aggregateType: 'business_days',
          aggregateId: oldDayId,
          payload: { id: oldDayId, businessDate },
          status: 'accepted',
          retryCount: 0,
          createdAt: snapshotTimestamp,
          deviceId: '',
          actorAdminId: currentAdminId,
        } as OutboxRecord, {
          success: true,
          result: { businessDayId: oldDayId, businessDay: authoritativeDay },
          rpcReached: true,
        });
        await refreshSyncData();
        showToast(locale === 'ar'
          ? 'اليوم موجود ومؤكد على الخادم. تم تصحيح ربط الطلبات التابعة، وسيعاد فحص مزامنتها دون لمس الدفعات.'
          : 'The day is confirmed on the server. Dependent orders were relinked and will be retried without touching payments.', 'success');
        await globalSyncBridge.requestManualSync();
        return;
      }
      const matchingDay = matchingRemoteDay;
      let targetDayId = '';
      let createdDayCommandId: string | null = null;
      let authoritativeDay: any = null;
      if (matchingDay) {
        const matchingDayClosed = Boolean(matchingDay.is_closed ?? matchingDay.isClosed ?? String(matchingDay.status || '').toUpperCase() === 'CLOSED');
        if (matchingDayClosed) {
          showToast(locale === 'ar'
            ? 'وجدت يوماً بنفس التاريخ لكنه مغلق. لم نربط الطلبات به؛ أعد فتح اليوم أولاً ثم أعد الاستعادة.'
            : 'A day with the same date exists, but it is closed. Orders were not reattached; reopen that day first, then retry recovery.', 'error');
          return;
        }
        const confirmed = window.confirm(locale === 'ar'
          ? 'وجدت يوماً موجوداً على الخادم بتاريخ ' + businessDate + '. سيتم ربط ' + affected.length + ' طلباً به دون تغيير أي مبالغ أو دفعات. هل توافق؟'
          : 'A canonical day already exists for ' + businessDate + '. Reattach ' + affected.length + ' queued orders without changing payments or balances?');
        if (!confirmed) return;
        targetDayId = String(matchingDay.id);
        const snapshotTimestamp = new Date().toISOString();
        authoritativeDay = {
          id: targetDayId,
          businessDate: String(matchingDay.business_date || matchingDay.businessDate || businessDate),
          displayNumber: matchingDay.display_number ?? matchingDay.displayNumber,
          status: String(matchingDay.status || 'OPEN').toUpperCase(),
          isClosed: Boolean(matchingDay.is_closed ?? matchingDay.isClosed),
          openedAt: matchingDay.opened_at ?? matchingDay.openedAt,
          closedAt: matchingDay.closed_at ?? matchingDay.closedAt,
          closedBy: matchingDay.closed_by ?? matchingDay.closedBy,
          createdAt: String(matchingDay.created_at || matchingDay.createdAt || snapshotTimestamp),
          updatedAt: String(matchingDay.updated_at || matchingDay.updatedAt || snapshotTimestamp),
          version: Number(matchingDay.version || 1),
        };
      } else {
        const confirmed = window.confirm(locale === 'ar'
          ? 'لم أجد يوماً على الخادم بتاريخ ' + businessDate + '. هل أنشئ اليوم بنفس معرّف اليوم الأصلي ثم أستعيد ' + affected.length + ' طلباً؟'
          : 'No canonical day exists for ' + businessDate + '. Create it using the original day ID, then restore ' + affected.length + ' queued orders?');
        if (!confirmed) return;
        const restored = await restoreMissingBusinessDay(businessDate, oldDayId, currentAdminId);
        targetDayId = restored.dayId;
        if (restored.created) createdDayCommandId = restored.commandId || targetDayId;
      }
      const latestSessionBeforeReconcile = await authService.getCurrentSession();
      if (String((latestSessionBeforeReconcile as any)?.userId ?? (latestSessionBeforeReconcile as any)?.id ?? '') !== currentAdminId) {
        throw new Error('ACCOUNT_CHANGED_DURING_BUSINESS_DAY_RECOVERY');
      }
      const recoveryCommand = {
        commandId: createdDayCommandId || '',
        commandType: 'OPEN_DAY',
        aggregateType: 'business_days',
        aggregateId: oldDayId,
        payload: { id: oldDayId, businessDate },
        status: createdDayCommandId ? 'pending' : 'accepted',
        retryCount: 0,
        createdAt: new Date().toISOString(),
        deviceId: '',
        actorAdminId: currentAdminId,
      } as OutboxRecord;
      await reconcileAcceptedBusinessDay(recoveryCommand, {
        success: true,
        result: { businessDayId: targetDayId, businessDay: authoritativeDay || undefined },
        rpcReached: true,
      });
      await refreshSyncData();
      showToast(locale === 'ar' ? 'تم تجهيز ' + affected.length + ' طلباً للاستعادة. جارٍ التحقق من المزامنة.' : 'Prepared ' + affected.length + ' orders for recovery. Verifying sync now.', 'success');
      await globalSyncBridge.requestManualSync();
    } catch (err: any) {
      showToast(err?.message || (locale === 'ar' ? 'تعذرت استعادة اليوم والطلبات.' : 'Could not recover the day and queued orders.'), 'error');
    } finally {
      await refreshSyncData();
      setIsSyncing(false);
    }
  };

  // Unblock & Retry single outbox item
  const handleUnblockSingle = async (commandId: string) => {
    try {
      const session = await authService.getCurrentSession();
      const currentAdminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
      if (!currentAdminId) return;
      const outbox = await localDb.listOutbox();
      const target = outbox.find((o) => o.commandId === commandId);
      if (!target || target.actorAdminId !== currentAdminId || target.status !== 'blocked') return;
      const targetHistory = await localDb.getHistoryByCommandId(commandId);
      const paymentNeedsProof = isPaymentReconciliationCandidate(
        target,
        targetHistory?.attemptCount
      );
      const paymentAbsenceVerified = /^PAYMENT_ABSENCE_VERIFIED:/i.test(String(target.lastError || ''));
      if (paymentNeedsProof && !paymentAbsenceVerified) {
        showToast(locale === 'ar'
          ? 'هذه الدفعة لا يجوز تحريرها مباشرة. افحصها من زر إصلاح المزامنة أولاً للتأكد من عدم وجودها على الخادم.'
          : 'This payment cannot be unblocked directly. Run Sync Repair first to verify it is absent from the server.',
          'error');
        return;
      }
      if (target && isMissingBusinessDayRecoveryItem(target)) {
        showToast(locale === 'ar'
          ? 'هذه العملية تحتاج استعادة اليوم المرتبط بها، وليس إعادة المحاولة العادية. بياناتها ما زالت محفوظة.'
          : 'This operation requires business-day recovery, not a normal retry. Its data is still preserved.', 'error');
        return;
      }
      if (target && isBinRequiredOutboxCommand(target)) {
        showToast(locale === 'ar'
          ? 'هذه العملية تحتاج إدخال BIN أولاً.'
          : 'This command requires BIN authorization first.', 'error');
        return;
      }
      const latestSession = await authService.getCurrentSession();
      if (String((latestSession as any)?.userId ?? (latestSession as any)?.id ?? '') !== currentAdminId) return;
      if (target) {
        await transitionOutboxToPending(target);
        await refreshSyncData();
        showToast(
          locale === 'ar' ? 'تم تحرير العملية بنجاح، جاري إعادة المزامنة...' : 'Command unblocked. Starting sync...',
          'success'
        );
        const syncSession = await authService.getCurrentSession();
        if (String((syncSession as any)?.userId ?? (syncSession as any)?.id ?? '') === currentAdminId) {
          handleManualSync();
        }
      }
    } catch (err: any) {
      console.error('Failed to unblock command:', err);
    }
  };

  // Apply one BIN to an explicitly selected batch. It is held only in transient
  // component/credential memory; transitionOutboxToPending redacts it before local persistence.
  const handleProvideBinForCommands = async (commandIds: string[]) => {
    if (commandIds.length === 0) {
      showToast(locale === 'ar' ? 'حدد عملية واحدة على الأقل' : 'Select at least one operation', 'error');
      return;
    }

    setSelectedBinCommandIds(commandIds);
    setBinInput('');
    setIsBinModalOpen(true);
  };

  const handleConfirmBin = async () => {
    const commandIds = selectedBinCommandIds;
    const normalizedBin = binInput.trim();

    if (commandIds.length === 0) {
      setIsBinModalOpen(false);
      setBinInput('');
      showToast(locale === 'ar' ? 'حدد عملية واحدة على الأقل' : 'Select at least one operation', 'error');
      return;
    }

    if (!/^\d{4,}$/.test(normalizedBin)) {
      showToast(locale === 'ar' ? 'BIN غير صالح: يجب أن يحتوي على 4 أرقام على الأقل' : 'Invalid BIN: enter at least 4 digits', 'error');
      return;
    }

    setIsBinModalOpen(false);
    setBinInput('');

    try {
      const currentSession = await authService.getCurrentSession();
      const currentAdminId = String((currentSession as any)?.userId ?? (currentSession as any)?.id ?? '');
      if (!currentAdminId) throw new Error('ACTIVE_ACCOUNT_NOT_VERIFIED');

      const outbox = await localDb.listOutbox();
      const history = await localDb.listHistory();
      const historyByCommand = new Map(history.map(record => [record.commandId, record]));
      const selected = outbox.filter((item) => {
        if (
          !commandIds.includes(item.commandId) ||
          item.actorAdminId !== currentAdminId ||
          !isBinRequiredOutboxCommand(item)
        ) return false;
        const needsPaymentProof = isPaymentReconciliationCandidate(
          item,
          historyByCommand.get(item.commandId)?.attemptCount
        );
        const absenceVerified = /^PAYMENT_ABSENCE_VERIFIED:/i.test(String(item.lastError || ''));
        return !isPaymentOutboxCommandType(item.commandType) || !needsPaymentProof || absenceVerified;
      });
      if (selected.length !== commandIds.length) {
        throw new Error('BIN_BATCH_CHANGED_OR_ACCOUNT_MISMATCH');
      }

      for (const target of selected) {
        const latestSession = await authService.getCurrentSession();
        if (String((latestSession as any)?.userId ?? (latestSession as any)?.id ?? '') !== currentAdminId) {
          throw new Error('ACCOUNT_CHANGED_DURING_BIN_AUTHORIZATION');
        }
        const payload = redactAuthorizationSecretsForSyncCenter(target.payload);
        target.payload = { ...payload, requiresBinAuthorization: true };
        setTransientBinCredential(target.commandId, currentAdminId, normalizedBin);
        await transitionOutboxToPending(target);
      }

      const syncSession = await authService.getCurrentSession();
      if (String((syncSession as any)?.userId ?? (syncSession as any)?.id ?? '') !== currentAdminId) {
        throw new Error('ACCOUNT_CHANGED_DURING_BIN_AUTHORIZATION');
      }
      setSelectedBinCommandIds([]);
      setBinInput('');
      await refreshSyncData();
      await handleManualSync();
      const postSyncSession = await authService.getCurrentSession();
      if (String((postSyncSession as any)?.userId ?? (postSyncSession as any)?.id ?? '') !== currentAdminId) {
        for (const commandId of commandIds) clearTransientBinCredential(commandId, currentAdminId);
        throw new Error('ACCOUNT_CHANGED_DURING_BIN_AUTHORIZATION');
      }
      // Resume the same diagnosis/recovery cycle after the user supplies fresh BIN.
      await handleRepairAll(true);
    } catch (err: any) {
      setBinInput('');
      setSelectedBinCommandIds([]);
      for (const commandId of commandIds) {
        const current = (await localDb.listOutbox().catch(() => [] as OutboxRecord[])).find(item => item.commandId === commandId);
        if (current?.actorAdminId) clearTransientBinCredential(commandId, current.actorAdminId);
      }
      showToast(
        err?.message ||
          (locale === 'ar' ? 'تعذر تجهيز العمليات للمزامنة' : 'Failed to authorize queued operations'),
        'error'
      );
    }
  };

  // Supply BIN for one sensitive command.
  const handleProvideBinForBlockedCommand = async (commandId: string) => {
    await handleProvideBinForCommands([commandId]);
  };

  // Remove single outbox item from queue
  const handleRemoveSingleOutbox = async (commandId: string) => {
    try {
      const session = await authService.getCurrentSession();
      const currentAdminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
      if (!currentAdminId) return;
      const current = (await localDb.listOutbox()).find((item) =>
        item.commandId === commandId && item.actorAdminId === currentAdminId
      );
      if (!current) return;
      if (current.status !== 'accepted') {
        showToast(locale === 'ar'
          ? 'لن نحذف عملية غير محسومة من طابور المزامنة حتى لا تضيع بياناتها. استخدم مسار الإصلاح المناسب.'
          : 'An unresolved command cannot be deleted from the sync queue; use its safe recovery path instead.',
          'error');
        return;
      }
      const latestSession = await authService.getCurrentSession();
      if (String((latestSession as any)?.userId ?? (latestSession as any)?.id ?? '') !== currentAdminId) return;
      await localDb.deleteOutbox(commandId);
      await refreshSyncData();
      showToast(
        locale === 'ar' ? 'تم حذف العملية من طابور الانتظار' : 'Operation removed from queue',
        'info'
      );
    } catch (err: any) {
      console.error('Failed to remove outbox item:', err);
    }
  };

  // Unblock ALL blocked outbox items
  const handleUnblockAll = async () => {
    try {
      setIsSyncing(true);
      const session = await authService.getCurrentSession();
      const currentAdminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
      if (!currentAdminId) {
        setIsSyncing(false);
        showToast(locale === 'ar' ? 'تعذر التحقق من الحساب الحالي' : 'Could not verify the active account', 'error');
        return;
      }
      const outbox = await localDb.listOutbox();
      let count = 0;
      let accountChanged = false;
      for (const item of outbox) {
        if (
          item.actorAdminId === currentAdminId &&
          item.status === 'blocked' &&
          !isMissingBusinessDayRecoveryItem(item) &&
          !isBinRequiredOutboxCommand(item) &&
          !isPaymentProofRequiredOutboxCommand(item)
        ) {
          const latestSession = await authService.getCurrentSession();
          if (String((latestSession as any)?.userId ?? (latestSession as any)?.id ?? '') !== currentAdminId) {
            accountChanged = true;
            break;
          }
          await transitionOutboxToPending(item);
          count++;
        }
      }
      await refreshSyncData();
      if (accountChanged) {
        showToast(locale === 'ar' ? 'تغير الحساب أثناء الإصلاح؛ أوقفنا العملية بأمان.' : 'The active account changed; the operation was stopped safely.', 'info');
        setIsSyncing(false);
        return;
      }
      if (count > 0) {
        showToast(
          locale === 'ar'
            ? `تم تحرير وإعادة تقييم ${count} عمليات محجوزة. جاري إرسالها للخدم الآن...`
            : `Unblocked ${count} operations. Starting sync now...`,
          'success'
        );
        const syncSession = await authService.getCurrentSession();
        if (String((syncSession as any)?.userId ?? (syncSession as any)?.id ?? '') !== currentAdminId) {
          setIsSyncing(false);
          return;
        }
        await handleManualSync();
      } else {
        showToast(
          locale === 'ar' ? 'لا توجد عمليات محجوزة حالياً' : 'No blocked operations found',
          'info'
        );
        setIsSyncing(false);
      }
    } catch (err: any) {
      console.error('Failed to unblock all commands:', err);
      setIsSyncing(false);
    }
  };

  // Retry only explicitly transient failures. The scheduler preserves causal FIFO
  // within each aggregate; conflicts, validation, and unknown RPC outcomes stay protected.
  const handleRetryFailedOldestFirst = async (includeCommandIds?: Set<string>) => {
    if (!isOnline) {
      showToast(locale === 'ar' ? 'لا يوجد اتصال بالإنترنت' : 'You are offline', 'error');
      return;
    }

    try {
      const currentSession = await authService.getCurrentSession();
      const currentAdminId = String((currentSession as any)?.userId ?? (currentSession as any)?.id ?? '');
      if (!currentAdminId) {
        showToast(locale === 'ar' ? 'تعذر التحقق من الحساب الحالي؛ لم نغيّر أي عملية.' : 'Could not verify the active account; no commands were changed.', 'error');
        return;
      }
      setActiveAdminId(currentAdminId);
      let outbox = await localDb.listOutbox();
      const customerCandidates = outbox.filter(item =>
        item.actorAdminId === currentAdminId &&
        item.commandType === 'CREATE_CUSTOMER' &&
        item.status === 'rejected' &&
        isRetryableOutboxError(item.lastError) &&
        (!includeCommandIds || includeCommandIds.has(item.commandId))
      );
      const safeCustomerCommandIds = new Set<string>();
      if (customerCandidates.length > 0) {
        try {
          const remoteCustomers = await readAuthoritativeCustomers();
          const verifiedSession = await authService.getCurrentSession();
          if (String((verifiedSession as any)?.userId ?? (verifiedSession as any)?.id ?? '') !== currentAdminId) {
            throw new Error('ACCOUNT_CHANGED_DURING_CUSTOMER_RECOVERY');
          }
          for (const item of customerCandidates) {
            const assessment = assessCustomerCreateRecovery(item, remoteCustomers, currentAdminId);
            if (assessment.safeToRetry) {
              safeCustomerCommandIds.add(item.commandId);
            } else {
              await markCustomerCreateForManualReview(
                item,
                assessment.reason,
                assessment.matchedCustomerIds || []
              );
            }
          }
        } catch (customerPreflightError: any) {
          if (String(customerPreflightError?.message || customerPreflightError).includes('ACCOUNT_CHANGED_DURING_CUSTOMER_RECOVERY')) {
            throw customerPreflightError;
          }
          console.warn('Customer create recovery preflight failed; customer commands remain protected:', customerPreflightError);
          showToast(
            locale === 'ar'
              ? 'تعذر فحص العملاء من الخادم؛ أوقفنا إعادة إنشاء العملاء لحين اكتمال التحقق.'
              : 'Could not verify customers on the server; customer creation retries were held safely.',
            'info'
          );
        }
        outbox = await localDb.listOutbox();
      }
      const failedCommands = getOldestFirstSafeRetryCommands(
        outbox,
        currentAdminId,
        isMissingBusinessDayRecoveryItem,
        isBinRequiredOutboxCommand,
        includeCommandIds
      ).filter(item => item.commandType !== 'CREATE_CUSTOMER' || safeCustomerCommandIds.has(item.commandId));

      if (failedCommands.length === 0) {
        showToast(
          locale === 'ar'
            ? 'لا توجد أخطاء مؤقتة آمنة لإعادة المحاولة. التعارضات وأخطاء الصلاحيات والتحقق تحتاج مراجعة منفصلة.'
            : 'No safely retryable transient failures. Conflicts, authorization, and validation errors require separate review.',
          'info'
        );
        return;
      }

      setIsSyncing(true);
      let requeued = 0;
      for (const item of failedCommands) {
        // Causal FIFO is enforced per order/customer by OutboxScheduler;
        // unrelated commands remain eligible when another aggregate is blocked.
        await transitionOutboxToPending(item);
        requeued++;
      }

      await refreshSyncData();
      if (requeued === 0) {
        setIsSyncing(false);
        return;
      }

      showToast(
        locale === 'ar'
          ? `تم تجهيز ${requeued} عملية فاشلة لإعادة المحاولة من الأقدم إلى الأحدث.`
          : `Queued ${requeued} failed operation(s) for retry, oldest first.`,
        'info'
      );
      await globalSyncBridge.requestManualSync();
    } catch (err: any) {
      console.error('Failed to retry failed commands oldest-first:', err);
      showToast(
        err?.message || (locale === 'ar' ? 'تعذرت إعادة محاولة العمليات الفاشلة' : 'Failed to retry failed operations'),
        'error'
      );
    } finally {
      await refreshSyncData();
      setIsSyncing(false);
    }
  };

  const setPaymentProofRecoveryState = async (
    item: OutboxRecord,
    state: 'PAYMENT_PROOF_REQUIRED' | 'PAYMENT_ABSENCE_VERIFIED',
    expectedAdminId: string,
    reason?: string
  ) => {
    const session = await authService.getCurrentSession();
    const activeAdminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
    if (!expectedAdminId || activeAdminId !== expectedAdminId || item.actorAdminId !== expectedAdminId) {
      throw new Error('ACCOUNT_CHANGED_DURING_SYNC_REPAIR');
    }
    const latest = (await localDb.listOutbox()).find(command => command.commandId === item.commandId);
    if (!latest || latest.actorAdminId !== expectedAdminId || latest.status === 'accepted') return;
    const originalError = String(latest.lastError || '')
      .replace(/^(?:PAYMENT_(?:PROOF_REQUIRED|ABSENCE_VERIFIED):\s*)+/i, '');
    const nextError = state + ': ' + (reason ? reason + ' | ' : '') +
      (originalError || 'Payment server proof is required before retry.');
    if (latest.lastError === nextError) return;
    const nextCommand = { ...latest, lastError: nextError };
    const history = await localDb.getHistoryByCommandId(item.commandId);
    const writeSession = await authService.getCurrentSession();
    const writeAdminId = String((writeSession as any)?.userId ?? (writeSession as any)?.id ?? '');
    if (writeAdminId !== expectedAdminId) throw new Error('ACCOUNT_CHANGED_DURING_SYNC_REPAIR');
    await localDb.runTransaction(['outbox', 'syncHistory'], 'readwrite', tx => {
      localDb.saveOutboxWithTx(tx, nextCommand);
      if (history) {
        localDb.saveHistoryWithTx(tx, {
          ...history,
          errorMessage: nextError,
          updatedAt: new Date().toISOString(),
        });
      }
    });
  };

  // One-click repair iterates through newly exposed roots until stable or user input is required.
  const handleRepairAll = async (allowAfterManualSync = false) => {
    if (!isOnline) {
      showToast(locale === 'ar' ? 'يلزم الاتصال بالإنترنت للإصلاح.' : 'An internet connection is required for repair.', 'error');
      return;
    }
    if ((isSyncing && !allowAfterManualSync) || repairInProgressRef.current) return;
    repairInProgressRef.current = true;

    const attemptedPaymentIds = new Set<string>();
    const protectedPaymentIds = new Set<string>();
    const attemptedDayIds = new Set<string>();
    const attemptedTransportIds = new Set<string>();
    let reconciledPayments = 0;
    let unresolvedPayments = 0;
    const schedulerPassSignatures = new Set<string>();
    let waitingForBin = false;

    let schedulerPassError: string | null = null;
    let repairAdminId = '';
    const assertRepairAccount = async () => {
      const session = await authService.getCurrentSession();
      const activeAdminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
      if (!repairAdminId || activeAdminId !== repairAdminId) {
        throw new Error('ACCOUNT_CHANGED_DURING_SYNC_REPAIR');
      }
    };
    const runSchedulerPass = async () => {
      setIsSyncing(true);
      try {
        await assertRepairAccount();
        await globalSyncBridge.requestManualSync();
        await assertRepairAccount();
        schedulerPassError = null;
      } catch (error: any) {
        if (String(error?.message || error).includes('ACCOUNT_CHANGED_DURING_SYNC_REPAIR')) throw error;
        schedulerPassError = String(error?.message || error || 'SYNC_PASS_FAILED');
        console.warn('Repair scheduler pass failed; continuing diagnosis:', error);
      } finally {
        await refreshSyncData();
        setIsSyncing(false);
      }
    };

    try {
      const currentSession = await authService.getCurrentSession();
      const currentAdminId = String((currentSession as any)?.userId ?? (currentSession as any)?.id ?? '');
      repairAdminId = currentAdminId;
      if (!currentAdminId) {
        showToast(locale === 'ar' ? 'تعذر التحقق من الحساب الحالي؛ لم نغيّر أي عملية.' : 'Could not verify the active account; no commands were changed.', 'error');
        return;
      }
      setActiveAdminId(currentAdminId);

      // Pull only before diagnosis. A full sync here could send an interrupted
      // payment before the server-proof gate below has examined it.
      try {
        await assertRepairAccount();
        await globalSyncBridge.requestLatestDataReload();
        await assertRepairAccount();
        schedulerPassError = null;
      } catch (pullError: any) {
        if (String(pullError?.message || pullError).includes('ACCOUNT_CHANGED_DURING_SYNC_REPAIR')) throw pullError;
        schedulerPassError = String(pullError?.message || pullError || 'INITIAL_PULL_FAILED');
        console.warn('Initial pull-only repair refresh failed; continuing with protected diagnosis:', pullError);
      }
      // Every command/day is attempted at most once per run; budget scales with the
      // actual queue instead of imposing a small fixed number of repair waves.
      const maxRepairPasses = Math.max(8, (await localDb.listOutbox()).length * 3 + 8);

      for (let pass = 0; pass < maxRepairPasses; pass++) {
        await assertRepairAccount();
        let didWork = false;
        let outbox = await localDb.listOutbox();

        // Every previously attempted failed payment is checked against actor-scoped server proof
        // before retry. A retry is exposed only after both payment and idempotency records are absent.
        const paymentHistory = await localDb.listHistory();
        const paymentHistoryByCommand = new Map(
          paymentHistory.map(history => [history.commandId, history])
        );
        const paymentCandidates = outbox.filter(item =>
          item.actorAdminId === currentAdminId &&
          isPaymentReconciliationCandidate(
            item,
            paymentHistoryByCommand.get(item.commandId)?.attemptCount
          ) &&
          !attemptedPaymentIds.has(item.commandId)
        );
        if (paymentCandidates.length > 0) {
          setIsSyncing(true);
          let reconciledThisPass = 0;
          try {
            for (const item of paymentCandidates) {
              attemptedPaymentIds.add(item.commandId);
              // A stale in-memory BIN must never authorize a payment replay before
              // this run completes its authoritative server proof.
              clearTransientBinCredential(item.commandId, currentAdminId);
              try {
                const result = await reconcileAlreadyAppliedPayment(item.commandId, currentAdminId);
                await assertRepairAccount();
                if (result.reason === 'ACTIVE_ACCOUNT_CHANGED') {
                  throw new Error('ACCOUNT_CHANGED_DURING_SYNC_REPAIR');
                }
                if (result.success) {
                  reconciledPayments++;
                  reconciledThisPass++;
                  continue;
                }
                const originalError = String(item.lastError || '')
                  .replace(/^(?:PAYMENT_(?:PROOF_REQUIRED|ABSENCE_VERIFIED):\s*)+/i, '');
                const explicitBinFailure = /BIN_REQUIRED|BIN is required|Invalid BIN|BIN_INVALID|Authorization required:\s*BIN/i.test(originalError);
                const paymentHistoryEntry = paymentHistoryByCommand.get(item.commandId);
                const wasInterruptedPending = ['pending', 'blocked'].includes(item.status) && (
                  !paymentHistoryEntry ||
                  Number(paymentHistoryEntry.attemptCount || 0) > 0 ||
                  /^PAYMENT_PROOF_REQUIRED:/i.test(String(item.lastError || ''))
                );
                if (
                  result.safeToRetry &&
                  (wasInterruptedPending || isRetryableOutboxError(originalError) || explicitBinFailure)
                ) {
                  // The server proved neither the processed-command row nor a payment
                  // row exists. Only now may this failed payment be exposed for fresh BIN.
                  await setPaymentProofRecoveryState(item, 'PAYMENT_ABSENCE_VERIFIED', currentAdminId);
                } else {
                  protectedPaymentIds.add(item.commandId);
                  unresolvedPayments++;
                  await setPaymentProofRecoveryState(item, 'PAYMENT_PROOF_REQUIRED', currentAdminId, result.reason);
                }
              } catch (verificationError) {
                const verificationMessage = String((verificationError as any)?.message || verificationError || '');
                if (verificationMessage.includes('ACCOUNT_CHANGED_DURING_SYNC_REPAIR') || verificationMessage === 'ACTIVE_ACCOUNT_CHANGED') {
                  throw verificationError;
                }
                await assertRepairAccount();
                console.warn('Payment reconciliation was inconclusive; keeping the command protected:', verificationError);
                protectedPaymentIds.add(item.commandId);
                unresolvedPayments++;
                await setPaymentProofRecoveryState(
                  item,
                  'PAYMENT_PROOF_REQUIRED',
                  currentAdminId,
                  String((verificationError as any)?.message || verificationError || 'SERVER_PAYMENT_PROOF_INCONCLUSIVE')
                );
              }
            }
          } finally {
            await refreshSyncData();
            setIsSyncing(false);
          }
          if (reconciledThisPass > 0) {
            await runSchedulerPass();
            didWork = true;
          }
        }

        // Missing-business-day recovery is deliberately user-selected per day.
        // Never sweep every affected day from the general repair action: the
        // dedicated day card invokes handleRecoverMissingBusinessDay(dayId) for
        // exactly one selected parent and its dependent order/item chain.
        // Retry every safe transport root once in this repair run. The dependency
        // scheduler preserves FIFO within causal order/customer streams while allowing
        // independent aggregates to continue past an unrelated permanent blocker.
        outbox = await localDb.listOutbox();
        const safeTransportRoots = getOldestFirstSafeRetryCommands(
          outbox,
          currentAdminId,
          isMissingBusinessDayRecoveryItem,
          isBinRequiredOutboxCommand
        ).filter(item => !attemptedTransportIds.has(item.commandId));
        if (safeTransportRoots.length > 0) {
          const commandIds = new Set(safeTransportRoots.map(item => item.commandId));
          for (const commandId of commandIds) attemptedTransportIds.add(commandId);
          await handleRetryFailedOldestFirst(commandIds);
          didWork = true;
          continue;
        }

        outbox = await localDb.listOutbox();
        const unclassifiedBlocked = outbox
          .filter(item =>
            item.actorAdminId === currentAdminId &&
            item.status === 'blocked' &&
            !isMissingBusinessDayRecoveryItem(item) &&
            !isBinRequiredOutboxCommand(item) &&
            !isPaymentProofRequiredOutboxCommand(item)
          )
          .sort((a, b) => a.commandId.localeCompare(b.commandId));
        const blockedSignature = JSON.stringify(unclassifiedBlocked.map(item => [
          item.commandId,
          item.status,
          String(item.lastError || ''),
        ]));
        if (unclassifiedBlocked.length > 0 && !schedulerPassSignatures.has(blockedSignature)) {
          schedulerPassSignatures.add(blockedSignature);
          await runSchedulerPass();
          didWork = true;
          continue;
        }

        const binCommandIds = outbox
          .filter(item =>
            item.actorAdminId === currentAdminId &&
            item.status !== 'accepted' &&
            item.status !== 'syncing' &&
            !protectedPaymentIds.has(item.commandId) &&
            !isPaymentProofRequiredOutboxCommand(item) &&
            isBinRequiredOutboxCommand(item)
          )
          .map(item => item.commandId);
        if (binCommandIds.length > 0) {
          await assertRepairAccount();
          waitingForBin = true;
          // The diagnostic pass is complete and paused only for user input.
          // Release the guard so the post-BIN continuation can start immediately.
          repairInProgressRef.current = false;
          handleProvideBinForCommands(binCommandIds);
          break;
        }

        if (!didWork) break;
      }

      // Finish with one guarded scheduler pass so every operation proven safe
      // during diagnosis is actually released. Payment-proof and reconciliation
      // blockers remain excluded by SyncEngine; BIN work pauses above.
      if (!waitingForBin && isOnline) {
        await runSchedulerPass();
      }

      await assertRepairAccount();
      const latestOutbox = await localDb.listOutbox();
      const latestHistoryByCommand = new Map<string, SyncHistoryRecord>((await localDb.listHistory()).map(history => [history.commandId, history]));
      if (reconciledPayments > 0) {
        showToast(
          locale === 'ar'
            ? 'تمت مطابقة ' + reconciledPayments + ' دفعة منفذة على الخادم دون إعادة إنشائها.'
            : reconciledPayments + ' already-processed payment(s) were reconciled without replay.',
          'success'
        );
      }
      if (unresolvedPayments > 0) {
        showToast(
          locale === 'ar'
            ? 'تعذر التحقق من ' + unresolvedPayments + ' دفعة على الخادم؛ بقيت محمية ولم نعد إرسالها.'
            : unresolvedPayments + ' failed payment(s) could not be verified against the server and were left untouched.',
          'error'
        );
      }
      const transportStillFailed = latestOutbox.some(item =>
        item.actorAdminId === currentAdminId &&
        item.status === 'rejected' &&
        isRetryableOutboxError(item.lastError) &&
        attemptedTransportIds.has(item.commandId)
      );
      if (transportStillFailed) {
        showToast(
          locale === 'ar'
            ? 'بقيت أخطاء مؤقتة بعد محاولة آمنة واحدة. لم نكرر المحاولة في نفس الجولة؛ افحص حالة الخادم والاتصال ثم أعد الإصلاح.'
            : 'Some transport failures remain after one safe attempt. They were not retried repeatedly in this run.',
          'info'
        );
      }
      const hasManualReview = latestOutbox.some(item =>
        item.actorAdminId === currentAdminId && (
          isPaymentProofRequiredOutboxCommand(item, latestHistoryByCommand.get(item.commandId)?.attemptCount) ||
          item.status === 'conflict' || (
            item.status === 'rejected' &&
            !/^PAYMENT_ABSENCE_VERIFIED:/i.test(String(item.lastError || '')) &&
            !isRetryableOutboxError(item.lastError)
          )
        )
      );
      if (hasManualReview) {
        showToast(
          locale === 'ar'
            ? 'بعض التعارضات أو الأخطاء الدائمة بقيت محمية وتحتاج مراجعة؛ لم نعد إرسالها.'
            : 'Some conflicts or permanent failures remain protected for review and were not replayed.',
          'info'
        );
      }
      const unresolvedBlocked = latestOutbox.some(item =>
        item.actorAdminId === currentAdminId &&
        item.status === 'blocked' &&
        !isMissingBusinessDayRecoveryItem(item) &&
        !isBinRequiredOutboxCommand(item) &&
        !isPaymentProofRequiredOutboxCommand(item)
      );
      if (unresolvedBlocked) {
        showToast(
          locale === 'ar'
            ? 'بقيت عمليات محجوبة بسبب اعتماديات لم تُحسم. لم نحررها عشوائياً؛ راجع سبب العملية السابقة في لوحة المزامنة.'
            : 'Some commands remain blocked by unresolved dependencies. They were not released blindly; review the parent command in Sync Center.',
          'info'
        );
      }
      const finalHistory = await localDb.listHistory();
      const finalHistoryByCommand = new Map(finalHistory.map(history => [history.commandId, history]));
      const remainingRepairable = latestOutbox.some(item => {
        if (item.actorAdminId !== currentAdminId) return false;
        const payload = (item.payload || {}) as Record<string, unknown>;
        const dayId = String(payload.dayId || payload.day_id || payload.businessDayId || payload.business_day_id || '');
        return (
          (isPaymentReconciliationCandidate(item, finalHistoryByCommand.get(item.commandId)?.attemptCount) &&
            !attemptedPaymentIds.has(item.commandId)) ||
          (isMissingBusinessDayRecoveryItem(item) && Boolean(dayId) && !attemptedDayIds.has(dayId)) ||
          (item.status === 'rejected' && isRetryableOutboxError(item.lastError) &&
            !attemptedTransportIds.has(item.commandId))
        );
      });
      if (remainingRepairable) {
        showToast(
          locale === 'ar'
            ? 'وصلنا حد جولات الإصلاح الآمن؛ بقيت عمليات لم تُجرّب بعد، ويمكن متابعة الإصلاح.'
            : 'The safe repair pass limit was reached; some commands remain for a later repair run.',
          'info'
        );
      }
      if (schedulerPassError) {
        showToast(
          locale === 'ar'
            ? 'تعذر إكمال إحدى دورات المزامنة: ' + schedulerPassError + '. بقيت العمليات محفوظة ويمكن متابعة التشخيص.'
            : 'A sync pass could not complete: ' + schedulerPassError + '. Commands remain preserved for diagnosis.',
          'error'
        );
      }
      if (waitingForBin) {
        showToast(
          locale === 'ar'
            ? 'توقف الإصلاح مؤقتاً بانتظار إدخال BIN. بعد التحقق سيكمل فحص بقية العمليات.'
            : 'Repair is paused for BIN authorization. The remaining queue will be rechecked after verification.',
          'info'
        );
      }
    } catch (err: any) {
      console.error('One-click sync repair failed:', err);
      if (String(err?.message || '').includes('ACCOUNT_CHANGED_DURING_SYNC_REPAIR')) {
        setIsBinModalOpen(false);
        setBinInput('');
        setSelectedBinCommandIds([]);
      }
      showToast(err?.message || (locale === 'ar' ? 'تعذر إكمال إصلاح المزامنة.' : 'Sync repair could not be completed.'), 'error');
    } finally {
      await refreshSyncData();
      setIsSyncing(false);
      repairInProgressRef.current = false;
    }
  };

  // Handle Manual Pull-only Reload
  const handleReloadLatestData = async () => {
    try {
      setIsSyncing(true);
      const res = await globalSyncBridge.requestLatestDataReload();
      showToast(
        locale === 'ar'
          ? `تم تحديث البيانات بنجاح. جلب ${res.pulled} تعديل.`
          : `Data reloaded successfully. Fetched ${res.pulled} changes.`,
        'success'
      );
    } catch (err: any) {
      console.error('Reload latest data error:', err);
      showToast(
        err.message || (locale === 'ar' ? 'تعذر جلب التحديثات الجديدة' : 'Failed to fetch latest updates'),
        'error'
      );
    } finally {
      await refreshSyncData();
      setIsSyncing(false);
    }
  };

  // Handle Clear Diagnostics History
  const handleClearDiagnostics = async () => {
    try {
      await localDb.clearSyncHistory();
      syncEventEmitter.emit({ type: 'sync_history_cleared', timestamp: new Date().toISOString() });
      clearSyncDiagnosticJournal();
      await refreshSyncData();
      showToast(
        locale === 'ar' ? 'تم تفريغ سجل تشخيصات المزامنة بنجاح' : 'Sync diagnostic log cleared successfully',
        'success'
      );
    } catch (err: any) {
      console.warn('Failed to clear sync diagnostics:', err);
      showToast(
        locale === 'ar' ? 'فشل تفريغ سجل التشخيصات' : 'Failed to clear sync diagnostics',
        'error'
      );
    }
  };

  // Open modal filtered to specific metric
  const handleOpenMetricFilter = (filterType: 'ALL' | 'SYNCED' | 'PENDING' | 'BLOCKED' | 'FAILED') => {
    setSessionFilter(filterType);
    setActiveTab('SESSION');
    setIsModalOpen(true);
  };

  // Date Formatting Helper
  const formatDate = (isoString?: string) => {
    if (!isoString) return locale === 'ar' ? 'غير متوفر' : 'Not available';
    try {
      const d = new Date(isoString);
      return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-US', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        day: 'numeric',
        month: 'short',
      }).format(d);
    } catch {
      return isoString;
    }
  };

  // Human-readable command translation
  const translateCommandType = (type: string, payload?: any): string => {
    switch (type) {
      case 'CREATE_CUSTOMER':
        return locale === 'ar' ? `إنشاء العميل (${payload?.name || 'جديد'})` : `Register Customer (${payload?.name || 'New'})`;
      case 'UPDATE_CUSTOMER':
        return locale === 'ar' ? `تعديل العميل (${payload?.name || 'بيانات العميل'})` : `Update Customer (${payload?.name || 'Details'})`;
      case 'CREATE_ORDER':
        return locale === 'ar' ? `إنشاء طلب جديد` : `Create New Order`;
      case 'UPDATE_ORDER':
        return locale === 'ar' ? `تعديل الطلب` : `Update Order`;
      case 'ADD_ORDER_ITEM':
        return locale === 'ar' ? `إضافة جهاز/عنصر للطلب` : `Add Order Item`;
      case 'RECORD_PAYMENT':
      case 'CREATE_LEDGER_ENTRY':
        return locale === 'ar' ? `تسجيل دفعة مالية (${payload?.amount || 0} شيكل)` : `Record Payment (${payload?.amount || 0})`;
      case 'OPEN_DAY':
      case 'CREATE_DAY':
        return locale === 'ar' ? `فتح يوم جديد` : `Open New Day`;
      case 'CLOSE_DAY':
        return locale === 'ar' ? `إغلاق اليوم` : `Close Day`;
      default:
        return type;
    }
  };

  // Status Badge Config for Concise Card
  const renderStatusCard = () => {
    switch (currentState) {
      case 'SYNCED':
        return {
          title: locale === 'ar' ? 'متزامن بالكامل' : 'Fully Synchronized',
          desc: locale === 'ar'
            ? 'جميع البيانات المحلية متطابقة ومتزامنة بالكامل مع الخادم السحابي.'
            : 'All local data is fully in sync with the remote cloud server.',
          badgeBg: 'bg-emerald-500/10 text-emerald-700 dark:text-[#8eb698]',
          icon: <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-[#8eb698]" />,
        };
      case 'SYNCING':
        return {
          title: locale === 'ar' ? 'جاري المزامنة الآن...' : 'Syncing in Progress...',
          desc: locale === 'ar'
            ? 'جاري إرسال التغييرات المحلية واستقبال التحديثات من الخادم.'
            : 'Sending local commands and fetching remote change updates.',
          badgeBg: 'bg-purple-500/10 text-purple-700 dark:text-purple-300',
          icon: <RefreshCw className="w-5 h-5 text-purple-600 dark:text-purple-400 animate-spin" />,
        };
      case 'PENDING':
        return {
          title: locale === 'ar' ? 'تغييرات بانتظار المزامنة' : 'Pending Operations',
          desc: locale === 'ar'
            ? `${pendingCount} عمليات محفوظة محلياً وبانتظار الإرسال تلقائياً.`
            : `${pendingCount} local operations queued in outbox waiting for sync.`,
          badgeBg: 'bg-blue-500/10 text-blue-700 dark:text-blue-300',
          icon: <Clock className="w-5 h-5 text-blue-600 dark:text-blue-400" />,
        };
      case 'BLOCKED':
        return {
          title: locale === 'ar'
            ? (missingDayRecoveryCount > 0 ? 'طلبات تحتاج استعادة اليوم' : 'عمليات محجوزة (تعتمد على أمر)')
            : (missingDayRecoveryCount > 0 ? 'Orders need business-day recovery' : 'Blocked Operations (Dependency)'),
          desc: locale === 'ar'
            ? (missingDayRecoveryCount > 0
              ? `توجد ${missingDayRecoveryCount} عمليات تحتاج التحقق من اليوم المرتبط بها. بياناتها محفوظة ولن نرسلها قبل حسم اعتماد اليوم.`
              : `توجد ${blockedCount} عمليات محجوزة بانتظار المزامنة. يمكن تحريرها ومزامنتها الآن.`)
            : (missingDayRecoveryCount > 0
              ? `${missingDayRecoveryCount} operations require authoritative verification of their business-day dependency. Their data is preserved and will not be sent until that dependency is resolved.`
              : `${blockedCount} operations blocked pending prerequisite commands.`),
          badgeBg: 'bg-amber-500/10 text-amber-700 dark:text-amber-300',
          icon: <Lock className="w-5 h-5 text-amber-600 dark:text-amber-400" />,
        };
      case 'FAILED':
        return {
          title: locale === 'ar' ? 'تعذرت مزامنة بعض العمليات' : 'Sync Error Encountered',
          desc: locale === 'ar'
            ? 'حدث تعثر في بعض العمليات، البيانات المحلية محفوظة ويمكن إعادة المحاولة.'
            : 'Some operations encountered errors. Local data is safely preserved.',
          badgeBg: 'bg-rose-500/10 text-rose-700 dark:text-rose-300',
          icon: <AlertTriangle className="w-5 h-5 text-rose-600 dark:text-rose-400" />,
        };
      case 'OFFLINE':
        return {
          title: locale === 'ar' ? 'يعمل دون إنترنت (Offline)' : 'Offline Mode Active',
          desc: locale === 'ar'
            ? 'التطبيق يعمل دون اتصال. البيانات محفوظة محلياً وستتزامن فور إعادة الاتصال.'
            : 'Working offline. Local data is preserved and will sync upon reconnection.',
          badgeBg: 'bg-gray-500/10 text-gray-700 dark:text-gray-300',
          icon: <Activity className="w-5 h-5 text-gray-500" />,
        };
      case 'AUTH_REQUIRED':
        return {
          title: locale === 'ar' ? 'الجلسة تحتاج إلى إعادة تحقق' : 'Auth Required',
          desc: locale === 'ar'
            ? 'انتهت صلاحية الجلسة السحابية أو تتطلب إعادة إثبات الهوية.'
            : 'Cloud session is unauthenticated or expired.',
          badgeBg: 'bg-orange-500/10 text-orange-700 dark:text-orange-300',
          icon: <ShieldAlert className="w-5 h-5 text-orange-600 dark:text-orange-400" />,
        };
    }
  };

  const statusCard = renderStatusCard();

  // ---------------------------------------------------------------------------
  // OUTBOX QUEUE & SESSION EVENT AGGREGATION (Always includes ALL active outbox items)
  // ---------------------------------------------------------------------------
  const sessionEvents = useMemo(() => {
    const combinedMap = new Map<string, {
      commandId: string;
      commandType: string;
      aggregateType: string;
      aggregateId: string;
      payload: any;
      status: 'SYNCED' | 'PENDING' | 'BLOCKED' | 'FAILED';
      createdAt: string;
      updatedAt?: string;
      errorMsg?: string;
      customerName?: string;
      customerId?: string;
      dayId?: string;
      requiresBusinessDayRecovery?: boolean;
      isOutboxActive: boolean;
    }>();

    // 1. ALL Active Outbox items currently in IndexedDB queue (MUST ALWAYS BE VISIBLE!)
    for (const item of outboxRecords) {
      const p = (item.payload as any) || {};
      let st: 'PENDING' | 'BLOCKED' | 'FAILED' = 'PENDING';
      if (item.status === 'blocked' || isMissingBusinessDayRecoveryItem(item)) st = 'BLOCKED';
      else if (item.status === 'rejected' || item.status === 'conflict') st = 'FAILED';

      combinedMap.set(item.commandId, {
        commandId: item.commandId,
        commandType: item.commandType,
        aggregateType: item.aggregateType,
        aggregateId: item.aggregateId,
        payload: p,
        status: st,
        createdAt: item.createdAt,
        updatedAt: item.createdAt,
        requiresBusinessDayRecovery: isMissingBusinessDayRecoveryItem(item),
        errorMsg: isMissingBusinessDayRecoveryItem(item)
          ? (locale === 'ar' ? 'اليوم المرتبط بهذه العملية محذوف. الطلب محفوظ ويحتاج إلى استعادة ربط اليوم قبل المزامنة.' : 'The referenced business day dependency needs authoritative verification. The order is preserved until its parent day is resolved before sync.')
          : item.lastError || (st === 'BLOCKED' ? (locale === 'ar' ? 'عملية محجوزة بانتظار إعادة تقييم التبعيات والمزامنة' : 'Blocked operation waiting for dependency sync') : undefined),
        customerName: p.customerName || p.name || p.customer_name,
        customerId: p.customerId || (item.aggregateType === 'customers' ? item.aggregateId : undefined),
        dayId: p.dayId,
        isOutboxActive: true,
      });
    }

    // 2. History items (Already completed syncs)
    for (const h of historyRecords) {
      const p = (h as any).payload || {};
      let st: 'SYNCED' | 'PENDING' | 'BLOCKED' | 'FAILED' = 'SYNCED';
      if (h.state === 'BLOCKED' || h.state === 'WAITING_DEPENDENCY') st = 'BLOCKED';
      else if (h.state === 'FAILED' || h.state === 'FAILED_PERMANENT') st = 'FAILED';
      else if (h.state === 'PENDING' || h.state === 'READY') st = 'PENDING';

      const existing = combinedMap.get(h.commandId);
      // Only add history if it's not already active in outbox OR if it succeeded
      if (!existing || st === 'SYNCED') {
        combinedMap.set(h.commandId, {
          commandId: h.commandId,
          commandType: h.commandType,
          aggregateType: h.entityType || h.commandType,
          aggregateId: h.entityId || h.commandId,
          payload: existing?.payload || p,
          status: st,
          createdAt: h.createdAt || existing?.createdAt || new Date().toISOString(),
          updatedAt: h.updatedAt,
          errorMsg: h.errorMessage || existing?.errorMsg,
          customerName: p.customerName || p.name || existing?.customerName,
          customerId: p.customerId || existing?.customerId,
          dayId: p.dayId || existing?.dayId,
          isOutboxActive: existing?.isOutboxActive || false,
        });
      }
    }

    const list = Array.from(combinedMap.values());
    list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return list;
  }, [outboxRecords, historyRecords, locale]);

  // Group Events by Entity (Customer / Day / System)
  const groupedSessionEvents = useMemo(() => {
    const groups = new Map<string, {
      groupTitle: string;
      groupType: 'CUSTOMER' | 'DAY' | 'SYSTEM';
      entityId?: string;
      events: typeof sessionEvents;
    }>();

    for (const evt of sessionEvents) {
      // Filter by status filter
      if (sessionFilter !== 'ALL' && evt.status !== sessionFilter) {
        continue;
      }
      // Search query filter
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const cmdTitle = translateCommandType(evt.commandType, evt.payload).toLowerCase();
        const cust = (evt.customerName || '').toLowerCase();
        if (!cmdTitle.includes(q) && !cust.includes(q) && !evt.commandId.includes(q)) {
          continue;
        }
      }

      let key = 'system';
      let title = locale === 'ar' ? 'عمليات النظام والعام' : 'General & System Operations';
      let type: 'CUSTOMER' | 'DAY' | 'SYSTEM' = 'SYSTEM';

      if (evt.customerName || evt.customerId) {
        key = `cust_${evt.customerId || evt.customerName}`;
        title = locale === 'ar' ? `العميل: ${evt.customerName || 'عميل محلي'}` : `Customer: ${evt.customerName || 'Local Customer'}`;
        type = 'CUSTOMER';
      } else if (evt.dayId || evt.commandType.includes('DAY')) {
        key = `day_${evt.dayId || 'current'}`;
        title = locale === 'ar' ? `إدارة تاريخ اليوم (${evt.dayId || 'اليوم الحقيقي'})` : `Business Day (${evt.dayId || 'Current'})`;
        type = 'DAY';
      }

      if (!groups.has(key)) {
        groups.set(key, { groupTitle: title, groupType: type, entityId: key, events: [] });
      }
      groups.get(key)!.events.push(evt);
    }

    return Array.from(groups.values());
  }, [sessionEvents, sessionFilter, searchQuery, locale]);

  return (
    <div className="space-y-3">
      {true && (
      <>
      <div className="rounded-2xl border border-gray-200 bg-white p-4 shadow-sm dark:border-[#24483f] dark:bg-[#102a24]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="rounded-xl bg-emerald-50 p-2 text-emerald-700 dark:bg-[#193c31] dark:text-[#a9d4b2]">{statusCard.icon}</div>
            <div>
              <h3 className="text-base font-bold text-gray-900 dark:text-[#daf1de]">{statusCard.title}</h3>
              <p className="mt-1 text-xs text-gray-500 dark:text-[#a8c5b5]">{statusCard.desc}</p>
            </div>
          </div>
          <span className={`rounded-full px-3 py-1 text-[11px] font-semibold ${statusCard.badgeBg}`}>{isOnline ? (locale === 'ar' ? 'متصل' : 'Online') : (locale === 'ar' ? 'غير متصل' : 'Offline')}</span>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <button type="button" onClick={() => handleOpenMetricFilter('PENDING')} className="rounded-xl border border-blue-200 bg-blue-50/70 p-3 text-start hover:bg-blue-100/70 dark:border-blue-900/50 dark:bg-blue-950/20">
          <span className="block text-[11px] text-blue-800 dark:text-blue-300">{locale === 'ar' ? 'بانتظار المزامنة' : 'Pending'}</span><span className="mt-1 block text-2xl font-bold tabular-nums text-blue-900 dark:text-blue-200">{pendingCount}</span>
        </button>
        <button type="button" onClick={() => handleOpenMetricFilter('BLOCKED')} className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 text-start hover:bg-amber-100/70 dark:border-amber-900/50 dark:bg-amber-950/20">
          <span className="block text-[11px] text-amber-800 dark:text-amber-300">{locale === 'ar' ? 'محجوزة' : 'Blocked'}</span><span className="mt-1 block text-2xl font-bold tabular-nums text-amber-900 dark:text-amber-200">{blockedCount}</span>
        </button>
        <button type="button" onClick={() => handleOpenMetricFilter('FAILED')} className="rounded-xl border border-rose-200 bg-rose-50/70 p-3 text-start hover:bg-rose-100/70 dark:border-rose-900/50 dark:bg-rose-950/20">
          <span className="block text-[11px] text-rose-800 dark:text-rose-300">{locale === 'ar' ? 'أخطاء' : 'Failed'}</span><span className="mt-1 block text-2xl font-bold tabular-nums text-rose-900 dark:text-rose-200">{failedCount}</span>
        </button>
        <div className="rounded-xl border border-gray-200 bg-gray-50 p-3 dark:border-[#31554e] dark:bg-[#18352d]">
          <span className="block text-[11px] text-gray-600 dark:text-[#a8c5b5]">{locale === 'ar' ? 'آخر تحديث سحابي' : 'Last cloud update'}</span><span className="mt-1 block text-sm font-bold text-gray-900 dark:text-[#daf1de]">{lastPulledAt ? formatDate(lastPulledAt) : (locale === 'ar' ? 'غير متوفر' : 'Not available')}</span>
        </div>
      </div>

      {/* Flat synchronization status section */}
      <SyncRepairPanel records={outboxRecords} historyRecords={historyRecords} adminId={activeAdminId} locale={locale} online={isOnline} busy={isSyncing} onRepairAll={() => handleRepairAll()} onRecoverDay={handleRecoverMissingBusinessDay} onAuthorizeBin={handleProvideBinForCommands} onExportDiagnostics={handleExportDiagnostics} />

      <div className="py-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          
          {/* Status Title & Icon */}
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 flex items-center justify-center shrink-0 text-gray-600 dark:text-[#8eb698]">
              {statusCard.icon}
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h4 className="text-sm font-bold text-gray-900 dark:text-[#daf1de]">
                  {statusCard.title}
                </h4>
                <span className="flex items-center gap-1 text-[10px] font-medium text-gray-600 dark:text-[#8eb698]">
                  {isOnline ? (
                    <>
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                      <span className="text-emerald-700 dark:text-[#8eb698]">Online</span>
                    </>
                  ) : (
                    <>
                      <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                      <span className="text-amber-700 dark:text-amber-300">Offline</span>
                    </>
                  )}
                </span>
              </div>
            </div>
          </div>

          {/* Open the full diagnostics page */}
          <div className="flex items-center gap-2 self-end sm:self-auto shrink-0">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setIsModalOpen(true)}
              className="text-xs h-9 px-3 cursor-pointer font-medium bg-transparent border-gray-300 dark:border-[#31554e] text-gray-700 dark:text-[#c1d5c8] hover:bg-gray-100 dark:hover:bg-[#0c2823] transition-colors rounded-md"
            >
              <Activity className={`w-4 h-4 ${isRTL ? 'ml-1.5' : 'mr-1.5'} text-gray-500 dark:text-[#8eb698]`} />
              <span>{locale === 'ar' ? 'إدارة وتفاصيل المزامنة' : 'Manage & Sync Details'}</span>
            </Button>
          </div>
        </div>
      </div>
      </>
      )}

      {true && (
      <div className="space-y-4">
        <div className="pb-3 border-b border-gray-200/80 dark:border-[#123832] flex items-center gap-3">
          <button type="button" onClick={() => setIsModalOpen(false)} className="w-8 h-8 shrink-0 flex items-center justify-center text-gray-500 hover:text-gray-900 hover:bg-gray-100 dark:hover:bg-[#0c312b] dark:hover:text-[#daf1de] transition-colors" aria-label={locale === 'ar' ? 'رجوع' : 'Back'}>
            <ChevronLeft className="w-4 h-4" />
          </button>
          <div className="min-w-0">
            <h3 className="text-base font-bold text-gray-900 dark:text-[#daf1de]">{locale === 'ar' ? 'مركز المزامنة وتشخيص الجلسة الحالية' : 'Sync Center & Session Diagnostics'}</h3>
          </div>
        </div>
        <div className="space-y-4">
          
          {/* Top Control Action Bar */}
          <div className="flex flex-col gap-3 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm dark:border-[#24483f] dark:bg-[#102a24] sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold text-gray-700 dark:text-[#daf1de]">
                {locale === 'ar' ? 'إجراءات المزامنة السريعة:' : 'Quick Sync Actions:'}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleExportDiagnostics}
                disabled={isSyncing}
                className="text-xs h-8 px-3 cursor-pointer border-emerald-300 dark:border-[#31554e] text-emerald-800 dark:text-[#daf1de] rounded-md"
                title={locale === 'ar' ? 'تصدير العمليات الفاشلة والمعلقة في ملف ZIP' : 'Export failed and pending sync diagnostics as ZIP'}
              >
                <Download className={`w-3.5 h-3.5 ${isRTL ? 'ml-1.5' : 'mr-1.5'}`} />
                <span>{locale === 'ar' ? 'تصدير ملف التشخيص ZIP' : 'Export Diagnostic ZIP'}</span>
              </Button>

              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleClearDiagnostics}
                disabled={isSyncing}
                className="text-xs h-8 px-3 cursor-pointer text-gray-700 dark:text-[#c1d5c8] hover:text-gray-900 dark:hover:text-white border-gray-300 dark:border-[#31554e] rounded-md"
              >
                <Trash2 className={`w-3.5 h-3.5 ${isRTL ? 'ml-1.5' : 'mr-1.5'}`} />
                <span>{locale === 'ar' ? 'تفريغ السجل' : 'Clear Log'}</span>
              </Button>

              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleReloadLatestData}
                disabled={isSyncing || !isOnline}
                className="text-xs h-8 px-3 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRTL ? 'ml-1.5' : 'mr-1.5'} ${isSyncing ? 'animate-spin' : ''}`} />
                <span>{locale === 'ar' ? 'تحديث السحابة' : 'Reload Latest'}</span>
              </Button>

              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => handleRetryFailedOldestFirst()}
                disabled={isSyncing || !isOnline || safeRetryCount === 0}
                className="text-xs h-8 px-3 cursor-pointer border-gray-300 dark:border-[#31554e] text-gray-700 dark:text-[#c1d5c8] hover:bg-gray-100 dark:hover:bg-[#0c2823] rounded-md"
              >
                <Play className={`w-3.5 h-3.5 ${isRTL ? 'ml-1.5' : 'mr-1.5'}`} />
                <span>{locale === 'ar' ? `إعادة محاولة الأخطاء المؤقتة الآمنة (${safeRetryCount})` : `Retry Safe Transient Failures (${safeRetryCount})`}</span>
              </Button>

              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleManualSync}
                disabled={isSyncing || !isOnline}
                className="text-xs h-8 px-3 cursor-pointer bg-transparent text-gray-700 dark:text-[#c1d5c8] border-gray-300 dark:border-[#31554e] hover:bg-gray-100 dark:hover:bg-[#0c2823] rounded-md"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRTL ? 'ml-1.5' : 'mr-1.5'} ${isSyncing ? 'animate-spin' : ''}`} />
                <span>{locale === 'ar' ? 'مزامنة الآن' : 'Sync Now'}</span>
              </Button>
            </div>
          </div>

          {missingDayGroups.length > 0 && (
            <section className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/20 p-3 space-y-3">
              <div className="flex items-start gap-2">
                <ShieldAlert className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <h4 className="text-sm font-bold text-amber-900 dark:text-amber-200">
                    {locale === 'ar' ? 'استعادة الطلبات المرتبطة بيوم محذوف' : 'Verify and recover orders linked to a business day'}
                  </h4>
                  <p className="text-xs text-amber-800 dark:text-amber-300 mt-1">
                    {locale === 'ar'
                      ? 'هذه الطلبات محفوظة على هذا الجهاز. سنفحص اليوم الأصلي على الخادم؛ إذا تعثر أمر فتحه بسبب الاتصال سنعيد نفس الأمر بمعرّفه وبياناته، وإذا وُجد يوم قانوني سنعتمد نتيجته. لن نغيّر المبالغ أو نعيد الدفعات.'
                      : 'These orders are preserved on this device. We will verify the original day on the server; if its original OPEN_DAY failed at transport, we retry that same command identity and payload. Any canonical day mapping is taken from the server response. Payments and ledger entries are not replayed.'}
                  </p>
                </div>
              </div>
              {missingDayGroups.map((group) => (
                <div key={group.dayId} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-lg bg-white/80 dark:bg-[#071f1b] border border-amber-200 dark:border-amber-900/60 p-3">
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-gray-900 dark:text-[#daf1de]">
                      {locale === 'ar' ? group.commands.length + ' طلب بانتظار استعادة اليوم' : group.commands.length + ' order(s) waiting for day recovery'}
                    </div>
                    <div className="text-[10px] text-gray-500 dark:text-[#8eb698] truncate" dir="ltr">
                      {group.dayId}
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isSyncing || !isOnline}
                    onClick={() => handleRecoverMissingBusinessDay(group.dayId)}
                    className="text-xs h-8 shrink-0 border-amber-400 dark:border-amber-700 text-amber-900 dark:text-amber-200"
                  >
                    <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
                    {locale === 'ar' ? 'فحص واستعادة الطلبات' : 'Check & Recover Orders'}
                  </Button>
                </div>
              ))}
            </section>
          )}

          {/* Compact, flat status metrics */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 rounded-xl border border-gray-200 bg-white p-2 dark:border-[#24483f] dark:bg-[#102a24]">
            <button type="button" onClick={() => handleOpenMetricFilter('PENDING')} className="p-3 text-start hover:bg-gray-50/70 dark:hover:bg-[#0b2924]/50 transition-colors">
              <span className="text-[11px] text-gray-500 dark:text-[#8eb698] block">{locale === 'ar' ? 'بانتظار المزامنة' : 'Pending Queue'}</span>
              <span className="mt-1 flex items-center gap-2 text-sm font-bold text-gray-900 dark:text-[#daf1de]"><Clock className="w-4 h-4 text-blue-500" />{pendingCount}</span>
            </button>
            <button type="button" onClick={() => handleOpenMetricFilter('BLOCKED')} className="p-3 text-start hover:bg-gray-50/70 dark:hover:bg-[#0b2924]/50 transition-colors">
              <span className="text-[11px] text-gray-500 dark:text-[#8eb698] block">{locale === 'ar' ? 'محجوزة لاعتماديات' : 'Blocked Dependencies'}</span>
              <span className="mt-1 flex items-center gap-2 text-sm font-bold text-amber-700 dark:text-amber-300"><Lock className="w-4 h-4 text-amber-500" />{blockedCount}</span>
            </button>
            <button type="button" onClick={() => handleOpenMetricFilter('FAILED')} className="p-3 text-start hover:bg-gray-50/70 dark:hover:bg-[#0b2924]/50 transition-colors">
              <span className="text-[11px] text-gray-500 dark:text-[#8eb698] block">{locale === 'ar' ? 'أخطاء موثقة' : 'Failed Count'}</span>
              <span className="mt-1 flex items-center gap-2 text-sm font-bold text-rose-700 dark:text-rose-300"><AlertTriangle className="w-4 h-4 text-rose-500" />{failedCount}</span>
            </button>
            <div className="p-3">
              <span className="text-[11px] text-gray-500 dark:text-[#8eb698] block">{locale === 'ar' ? 'آخر مزامنة' : 'Last Sync'}</span>
              <span className="text-[11px] font-semibold text-gray-800 dark:text-[#daf1de] block mt-1 truncate">{lastPulledAt ? formatDate(lastPulledAt) : (locale === 'ar' ? 'غير متوفر' : 'Not available')}</span>
            </div>
          </div>

          {/* Dedicated BIN authorization queue. This is independent from dependency-blocked items. */}
          {binRequiredCount > 0 && (
            <div className="py-3 border-b border-gray-200/80 dark:border-[#123832] space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 text-emerald-900 dark:text-emerald-200 text-xs">
                  <ShieldAlert className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <div>
                    <div className="font-bold">
                      {locale === 'ar' ? `عمليات تحتاج BIN (${binRequiredCount})` : `Operations requiring BIN (${binRequiredCount})`}
                    </div>
                    <div className="text-[11px] opacity-80">
                      {locale === 'ar'
                        ? 'حدد العمليات التي تريد اعتمادها، ثم أدخل BIN مرة واحدة. الخادم يتحقق من كل عملية بشكل مستقل.'
                        : 'Select the operations to authorize, then enter BIN once. The server validates each command independently.'}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedBinCommandIds(
                        selectedBinCommandIds.length === binRequiredItems.length
                          ? []
                          : binRequiredItems.map((o) => o.commandId)
                      )
                    }
                    className="px-2.5 py-1 text-[10px] font-medium border border-gray-300 dark:border-[#31554e] text-gray-700 dark:text-[#c1d5c8] hover:bg-gray-100 dark:hover:bg-[#0c2823] rounded-md"
                  >
                    {selectedBinCommandIds.length === binRequiredItems.length
                      ? (locale === 'ar' ? 'إلغاء تحديد الكل' : 'Clear all')
                      : (locale === 'ar' ? 'تحديد الكل' : 'Select all')}
                  </button>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => handleProvideBinForCommands(selectedBinCommandIds)}
                    disabled={isSyncing || !isOnline || selectedBinCommandIds.length === 0}
                    className="text-xs h-8 px-3 cursor-pointer font-medium bg-gray-700 hover:bg-gray-800 dark:bg-[#24443c] dark:hover:bg-[#31554e] text-white rounded-md"
                  >
                    {locale === 'ar'
                      ? `إدخال BIN (${selectedBinCommandIds.length})`
                      : `Enter BIN (${selectedBinCommandIds.length})`}
                  </Button>
                </div>
              </div>

              <div className="space-y-1.5">
                {binRequiredItems.map((item) => {
                  const payload = (item.payload || {}) as any;
                  const checked = selectedBinCommandIds.includes(item.commandId);
                  return (
                    <label
                      key={item.commandId}
                      className="flex items-center gap-2.5 py-2 border-b border-gray-100 dark:border-[#173a33] cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setSelectedBinCommandIds((prev) =>
                            checked
                              ? prev.filter((id) => id !== item.commandId)
                              : [...prev, item.commandId]
                          )
                        }
                        className="w-4 h-4 accent-emerald-600"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold text-gray-900 dark:text-[#daf1de] truncate">
                          {translateCommandType(item.commandType, payload)}
                        </div>
                        <div className="text-[10px] text-gray-500 dark:text-[#8eb698] truncate">
                          {payload?.customerName || payload?.customer_name || payload?.name || item.aggregateId}
                          {item.lastError ? ` — ${item.lastError}` : ''}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>
          )}


          <Modal
            isOpen={isBinModalOpen}
            onClose={() => {
              setIsBinModalOpen(false);
              setBinInput('');
              setSelectedBinCommandIds([]);
            }}
            title={locale === 'ar' ? 'إدخال BIN' : 'Enter BIN'}
            className="max-w-md"
          >
            <div className="space-y-4">
              <p className="text-sm text-gray-600 dark:text-[#8eb698]">
                {locale === 'ar'
                  ? `أدخل BIN مرة واحدة لاعتماد ${selectedBinCommandIds.length} عمليات محددة. سيتم التحقق من كل عملية من الخادم.`
                  : `Enter BIN once to authorize ${selectedBinCommandIds.length} selected operations. The server will validate each command.`}
              </p>
              <input
                type="password"
                value={binInput}
                onChange={(e) => setBinInput(e.target.value.replace(/\D/g, ''))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    void handleConfirmBin();
                  }
                }}
                inputMode="numeric"
                autoFocus
                autoComplete="off"
                maxLength={32}
                placeholder={locale === 'ar' ? 'أدخل BIN هنا' : 'Enter BIN here'}
                className="w-full h-11 px-3 rounded-md border border-gray-300 dark:border-[#31554e] bg-white dark:bg-[#041714] text-gray-900 dark:text-[#daf1de] outline-none focus:border-gray-500"
              />
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setIsBinModalOpen(false);
                    setBinInput('');
                    setSelectedBinCommandIds([]);
                  }}
                >
                  {locale === 'ar' ? 'إلغاء' : 'Cancel'}
                </Button>
                <Button
                  type="button"
                  onClick={() => void handleConfirmBin()}
                  disabled={!/^\d{4,}$/.test(binInput.trim()) || isSyncing || !isOnline}
                  className="bg-gray-700 hover:bg-gray-800 dark:bg-[#24443c] dark:hover:bg-[#31554e] text-white rounded-md"
                >
                  {locale === 'ar' ? 'اعتماد ومزامنة' : 'Authorize & Sync'}
                </Button>
              </div>
            </div>
          </Modal>

          {/* Prominent Action Banner when Blocked Items Exist */}
          {blockedCount > 0 && (
            <div className="py-3 border-b border-gray-200 dark:border-[#123832] flex flex-col sm:flex-row items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 text-gray-700 dark:text-[#c1d5c8] text-xs">
                <Lock className="w-4 h-4 text-gray-500 dark:text-[#8eb698] shrink-0" />
                <span>
                  {locale === 'ar'
                    ? `توجد ${blockedCount} عمليات محجوزة في طابور الانتظار. انقر للتحرير والمزامنة الآن.`
                    : `${blockedCount} operations are currently blocked in queue.`}
                </span>
              </div>

              <Button
                type="button"
                size="sm"
                onClick={handleUnblockAll}
                disabled={isSyncing}
                className="text-xs h-8 px-3 cursor-pointer font-medium bg-gray-700 hover:bg-gray-800 dark:bg-[#24443c] dark:hover:bg-[#31554e] text-white shrink-0 rounded-md"
              >
                <Unlock className={`w-3.5 h-3.5 ${isRTL ? 'ml-1.5' : 'mr-1.5'} ${isSyncing ? 'animate-spin' : ''}`} />
                <span>{locale === 'ar' ? `إعادة تقييم ومزامنة الـ (${blockedCount}) الآن` : `Unblock & Sync (${blockedCount})`}</span>
              </Button>
            </div>
          )}

          {/* Modal Tab Navigation Header */}
          <div className="flex items-center border-b border-gray-200 dark:border-[#123832] pt-2">
            <button
              type="button"
              onClick={() => setActiveTab('SESSION')}
              className={`pb-2.5 px-4 text-xs font-bold transition-all border-b-2 cursor-pointer flex items-center gap-2 ${
                activeTab === 'SESSION'
                  ? 'border-gray-600 text-gray-800 dark:text-[#daf1de]'
                  : 'border-transparent text-gray-500 dark:text-[#8eb698] hover:text-gray-900'
              }`}
            >
              <Activity className="w-4 h-4" />
              <span>{locale === 'ar' ? 'طابور الانتظار وسجل الأحداث' : 'Outbox Queue & Event Log'}</span>
              <span className="text-[10px] text-gray-500 dark:text-[#8eb698]">
                {sessionEvents.length}
              </span>
            </button>

            {isSuperAdmin && (
              <button
                type="button"
                onClick={() => setActiveTab('DIAGNOSTICS')}
                className={`pb-2.5 px-4 text-xs font-bold transition-all border-b-2 cursor-pointer flex items-center gap-2 ${
                  activeTab === 'DIAGNOSTICS'
                    ? 'border-gray-600 text-gray-800 dark:text-[#daf1de]'
                    : 'border-transparent text-gray-500 dark:text-[#8eb698] hover:text-gray-900'
                }`}
              >
                <Terminal className="w-4 h-4" />
                <span>{locale === 'ar' ? 'تشخيصات المطورين' : 'Developer Diagnostics'}</span>
              </button>
            )}
          </div>

          {/* TAB 1: OUTBOX QUEUE & SESSION EVENT LOG */}
          {activeTab === 'SESSION' && (
            <div className="space-y-4">
              
              {/* Filter Controls Bar */}
              <div className="flex flex-col sm:flex-row items-center justify-between gap-3">
                
                {/* Search Box */}
                <div className="relative w-full sm:w-64">
                  <Search className={`w-3.5 h-3.5 absolute top-2.5 ${isRTL ? 'right-3' : 'left-3'} text-gray-400`} />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={locale === 'ar' ? 'بحث بالعميل أو العملية...' : 'Filter by customer/operation...'}
                    className={`w-full h-8 text-xs rounded-md bg-white dark:bg-[#041714] border border-gray-300 dark:border-[#31554e] ${
                      isRTL ? 'pr-8 pl-3' : 'pl-8 pr-3'
                    } text-gray-900 dark:text-[#daf1de] focus:outline-none focus:border-gray-500`}
                  />
                </div>

                {/* Status Filter Buttons */}
                <div className="flex items-center gap-1 overflow-x-auto w-full sm:w-auto">
                  {(['ALL', 'SYNCED', 'PENDING', 'BLOCKED', 'FAILED'] as const).map((filterVal) => (
                    <button
                      key={filterVal}
                      type="button"
                      onClick={() => setSessionFilter(filterVal)}
                      className={`px-2.5 py-1 rounded-md text-[11px] font-medium cursor-pointer transition-colors whitespace-nowrap ${
                        sessionFilter === filterVal
                          ? 'bg-gray-700 dark:bg-[#24443c] text-white'
                          : 'bg-transparent border border-gray-200 dark:border-[#24443c] text-gray-600 dark:text-[#a8c0b2] hover:bg-gray-100 dark:hover:bg-[#0c2823]'
                      }`}
                    >
                      {filterVal === 'ALL' && (locale === 'ar' ? 'الكل' : 'All')}
                      {filterVal === 'SYNCED' && (locale === 'ar' ? 'تمت المزامنة' : 'Synced')}
                      {filterVal === 'PENDING' && (locale === 'ar' ? 'بانتظار المزامنة' : 'Pending')}
                      {filterVal === 'BLOCKED' && (locale === 'ar' ? `محجوزة (${blockedCount})` : `Blocked (${blockedCount})`)}
                      {filterVal === 'FAILED' && (locale === 'ar' ? 'تعثرت' : 'Failed')}
                    </button>
                  ))}
                </div>
              </div>

              {/* Event Groups List */}
              {groupedSessionEvents.length === 0 ? (
                <div className="py-8 text-center border-y border-gray-200 dark:border-[#123832]">
                  <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto mb-2 opacity-80" />
                  <p className="text-xs font-semibold text-gray-700 dark:text-[#daf1de]">
                    {locale === 'ar' ? 'لا توجد عمليات بهذا الفلتر في طابور الانتظار' : 'No operations matching filter in queue.'}
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-gray-200 dark:divide-[#123832]">
                  {groupedSessionEvents.map((group) => (
                    <div
                      key={group.entityId}
                      className="py-3"
                    >
                      {/* Group Header */}
                      <div className="py-2.5 border-b border-gray-200 dark:border-[#123832] flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          {group.groupType === 'CUSTOMER' && <Users className="w-4 h-4 text-emerald-600 dark:text-[#8eb698]" />}
                          {group.groupType === 'DAY' && <Calendar className="w-4 h-4 text-gray-500 dark:text-[#8eb698]" />}
                          {group.groupType === 'SYSTEM' && <Layers className="w-4 h-4 text-gray-500 dark:text-[#8eb698]" />}
                          <span className="text-xs font-bold text-gray-900 dark:text-[#daf1de]">
                            {group.groupTitle}
                          </span>
                        </div>
                        <span className="text-[10px] font-semibold text-gray-500 dark:text-[#8eb698]">
                          {group.events.length} {locale === 'ar' ? 'عمليات' : 'events'}
                        </span>
                      </div>

                      {/* Group Items Timeline */}
                      <div className="divide-y divide-gray-100 dark:divide-[#0f302b]">
                        {group.events.map((evt) => {
                          const isSelected = selectedRecordId === evt.commandId;
                          return (
                            <div
                              key={evt.commandId}
                              className={`py-3 px-1 transition-colors cursor-pointer hover:bg-gray-50/60 dark:hover:bg-[#082823] ${
                                isSelected ? 'bg-gray-50 dark:bg-[#0c2823]' : ''
                              }`}
                              onClick={() => setSelectedRecordId(isSelected ? null : evt.commandId)}
                            >
                              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                                <div className="flex items-center gap-2.5">
                                  {evt.status === 'SYNCED' && <CheckCircle2 className="w-4 h-4 text-gray-500 shrink-0" />}
                                  {evt.status === 'PENDING' && <Clock className="w-4 h-4 text-gray-500 shrink-0" />}
                                  {evt.status === 'BLOCKED' && <Lock className="w-4 h-4 text-gray-500 shrink-0" />}
                                  {evt.status === 'FAILED' && <AlertTriangle className="w-4 h-4 text-gray-500 shrink-0" />}

                                  <div>
                                    <span className="text-xs font-semibold text-gray-900 dark:text-[#daf1de] block">
                                      {translateCommandType(evt.commandType, evt.payload)}
                                    </span>
                                    <span className="text-[10px] text-gray-400 block mt-0.5">
                                      {formatDate(evt.createdAt)}
                                    </span>
                                  </div>
                                </div>

                                <div className="flex items-center gap-2 self-end sm:self-auto shrink-0">
                                  {/* Individual Action Buttons for Blocked/Pending items */}
                                  {evt.isOutboxActive && evt.status === 'BLOCKED' && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleUnblockSingle(evt.commandId);
                                      }}
                                      className="px-2 py-1 text-[10px] font-medium border border-gray-300 dark:border-[#31554e] text-gray-700 dark:text-[#c1d5c8] hover:bg-gray-100 dark:hover:bg-[#0c2823] cursor-pointer transition-colors rounded-md"
                                    >
                                      {locale === 'ar' ? 'إلغاء الحجز ومزامنة' : 'Unblock & Sync'}
                                    </button>
                                  )}

                                  {evt.isOutboxActive && !evt.requiresBusinessDayRecovery && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleRemoveSingleOutbox(evt.commandId);
                                      }}
                                      className="px-2 py-1 text-[10px] font-medium text-gray-600 dark:text-[#c1d5c8] hover:bg-gray-100 dark:hover:bg-[#0c2823] cursor-pointer transition-colors border border-gray-300 dark:border-[#31554e] rounded-md"
                                      title={locale === 'ar' ? 'حذف العملية من طابور المزامنة' : 'Remove from queue'}
                                    >
                                      {locale === 'ar' ? 'حذف' : 'Remove'}
                                    </button>
                                  )}

                                  <span className="text-[10px] font-medium text-gray-600 dark:text-[#a8c0b2]">
                                    {evt.status === 'SYNCED' && (locale === 'ar' ? 'تمت المزامنة بنجاح' : 'Synced')}
                                    {evt.status === 'PENDING' && (locale === 'ar' ? 'بانتظار الإرسال' : 'Pending')}
                                    {evt.status === 'BLOCKED' && (locale === 'ar' ? 'محجوزة (تعتمد على أمر)' : 'Blocked')}
                                    {evt.status === 'FAILED' && (locale === 'ar' ? 'تعثرت المزامنة' : 'Failed')}
                                  </span>

                                  {isSelected ? (
                                    <ChevronUp className="w-3.5 h-3.5 text-gray-400" />
                                  ) : (
                                    <ChevronDown className="w-3.5 h-3.5 text-gray-400" />
                                  )}
                                </div>
                              </div>

                              {/* Detailed Inspection Drawer */}
                              {isSelected && (
                                <div className="mt-2.5 pt-2.5 border-t border-gray-200 dark:border-[#123832] text-[11px] space-y-1.5 text-gray-600 dark:text-[#8eb698] font-mono">
                                  <div><strong className="text-gray-900 dark:text-[#daf1de]">Command ID:</strong> {evt.commandId}</div>
                                  <div><strong className="text-gray-900 dark:text-[#daf1de]">Command Type:</strong> {evt.commandType}</div>
                                  {evt.errorMsg && (
                                    <div className="py-2 border-y border-gray-200 dark:border-[#31554e] text-gray-700 dark:text-[#c1d5c8] font-sans mt-1">
                                      <strong>{locale === 'ar' ? 'سبب تعليق/حجز العملية:' : 'Blocking Cause:'}</strong> {evt.errorMsg}
                                    </div>
                                  )}
                                  <div className="pt-1">
                                    <strong className="text-gray-900 dark:text-[#daf1de]">Payload Details:</strong>
                                    <pre className="text-[10px] mt-0.5 p-1.5 rounded bg-gray-100 dark:bg-gray-950 text-gray-800 dark:text-gray-200 overflow-x-auto">
                                      {JSON.stringify(evt.payload, null, 2)}
                                    </pre>
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* TAB 2: DEVELOPER DIAGNOSTICS LOG (Super Admin) */}
          {activeTab === 'DIAGNOSTICS' && isSuperAdmin && (
            <div className="space-y-3 py-3 text-xs font-mono overflow-hidden">
              <div className="flex items-center justify-between border-b border-gray-800 pb-2 text-[11px] text-gray-400">
                <div className="flex items-center gap-3">
                  <span>Total History Entries: {historyRecords.length}</span>
                  {historyRecords.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearDiagnostics}
                      className="text-rose-400 hover:text-rose-300 underline cursor-pointer text-[10px]"
                    >
                      {locale === 'ar' ? 'تفريغ السجل' : 'Clear Log'}
                    </button>
                  )}
                </div>
                <span>Outbox Queue Size: {outboxRecords.length}</span>
              </div>

              {historyRecords.length === 0 ? (
                <div className="py-8 text-center text-gray-500 italic">
                  {locale === 'ar' ? 'لا توجد سجلات مزامنة فنية بعد' : 'No sync history records available.'}
                </div>
              ) : (
                <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
                  {historyRecords.map((rec) => {
                    const isSelected = selectedRecordId === rec.commandId;
                    return (
                      <div
                        key={rec.historyId || rec.commandId}
                        className={`py-2.5 border-b border-gray-200 dark:border-[#24443c] transition-colors cursor-pointer text-gray-700 dark:text-[#c1d5c8] hover:bg-gray-50 dark:hover:bg-[#0c2823] ${
                          rec.state === 'SUCCESS' || rec.state === 'SUCCEEDED'
                            ? ''
                            : rec.state === 'BLOCKED'
                            ? ''
                            : ''
                        }`}
                        onClick={() => setSelectedRecordId(isSelected ? null : rec.commandId)}
                      >
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="font-bold text-gray-100">{rec.commandType}</span>
                          <span className="text-[10px] uppercase font-semibold text-gray-500 dark:text-[#8eb698]">
                            {rec.state}
                          </span>
                        </div>

                        <div className="text-[10px] text-gray-400 mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
                          <span>cmd: {rec.commandId}</span>
                          <span>entity: {rec.entityType}/{rec.entityId}</span>
                          <span>attempts: {rec.attemptCount}</span>
                        </div>

                        {rec.errorMessage && (
                          <div className="mt-1 py-1.5 border-y border-gray-200 dark:border-[#31554e] text-gray-700 dark:text-[#c1d5c8]">
                            <span className="font-semibold">{rec.errorClass || 'ERROR'}:</span> {rec.errorMessage}
                          </div>
                        )}

                        {isSelected && (
                          <div className="mt-2 pt-2 border-t border-gray-200 dark:border-[#31554e] text-[10px] space-y-1 text-gray-600 dark:text-[#a8c0b2]">
                            <div><strong className="text-gray-400">GroupId:</strong> {rec.groupId || 'N/A'}</div>
                            <div><strong className="text-gray-400">FailureStage:</strong> {rec.failureStage || 'N/A'}</div>
                            <div><strong className="text-gray-400">RpcReached:</strong> {rec.rpcReached ? 'YES' : 'NO'}</div>
                            <div><strong className="text-gray-400">RetryEligible:</strong> {rec.retryEligible ? 'YES' : 'NO'}</div>
                            <div><strong className="text-gray-400">DependencyCmd:</strong> {rec.dependencyCommandId || 'None'}</div>
                            <div><strong className="text-gray-400">CreatedAt:</strong> {rec.createdAt}</div>
                            <div><strong className="text-gray-400">UpdatedAt:</strong> {rec.updatedAt}</div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

        </div>
      </div>
      )}
    </div>
  );
};