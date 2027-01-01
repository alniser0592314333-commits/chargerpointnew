import { globalSyncEngine, applyRemoteChange, resetCanonicalReadModelsForReplay, setTransactionCommittedHook } from '../../components/pages/dayOrdersStore';
import { localDb } from '../localDb/localDb';
import { authService } from '../../services/auth/authService';

export class SyncBridge {
  private isSyncing = false;
  private pendingWorkNotify = false;
  private backgroundSyncSuspensions = 0;
  private activeSyncPromise: Promise<any> | null = null;
  private activeSyncStartedAt: number | null = null;
  private activeSyncKind: string | null = null;

  getDiagnostics(): { isSyncing: boolean; activeSyncKind: string | null; activeSyncAgeMs: number | null; backgroundSyncSuspensions: number; pendingWorkNotify: boolean; hasActivePromise: boolean; engine: ReturnType<typeof globalSyncEngine.getDiagnostics> } {
    return {
      isSyncing: this.isSyncing,
      activeSyncKind: this.activeSyncKind,
      activeSyncAgeMs: this.activeSyncStartedAt === null ? null : Math.max(0, Date.now() - this.activeSyncStartedAt),
      backgroundSyncSuspensions: this.backgroundSyncSuspensions,
      pendingWorkNotify: this.pendingWorkNotify,
      hasActivePromise: Boolean(this.activeSyncPromise),
      engine: globalSyncEngine.getDiagnostics(),
    };
  }

  private createIdleTimeoutError(waitedMs: number): Error {
    const diagnostic = this.getDiagnostics();
    return new Error(
      'SYNC_IDLE_TIMEOUT: تعذّر انتظار انتهاء دورة المزامنة خلال المهلة المحددة. لم نبدأ الإصلاح.' +
      ' | waitedMs=' + waitedMs +
      ' | activeSyncKind=' + String(diagnostic.activeSyncKind || 'unknown') +
      ' | activeSyncAgeMs=' + String(diagnostic.activeSyncAgeMs ?? 'unknown') +
      ' | isSyncing=' + String(diagnostic.isSyncing) +
      ' | backgroundSyncSuspensions=' + diagnostic.backgroundSyncSuspensions +
      ' | pendingWorkNotify=' + String(diagnostic.pendingWorkNotify) +
      ' | hasActivePromise=' + String(diagnostic.hasActivePromise) +
      ' | engineStage=' + diagnostic.engine.stage +
      ' | engineStageAgeMs=' + String(diagnostic.engine.stageAgeMs ?? 'unknown') +
      ' | engineCommandId=' + String(diagnostic.engine.commandId || 'none') +
      ' | engineDetail=' + String(diagnostic.engine.detail || 'none')
    );
  }

  constructor() {
    // Wire up delta change applier to globalSyncEngine
    globalSyncEngine.onDeltaApplied = applyRemoteChange;
    globalSyncEngine.onAuthoritativeReset = resetCanonicalReadModelsForReplay;
    // Wire up transaction commit hook to trigger background sync coordinator
    setTransactionCommittedHook(() => {
      this.notifyOutboxWorkAvailable().catch((err) => {
        console.warn('Background sync error on commit hook:', err);
      });
    });
  }

  /**
   * globalSyncBridge.notifyOutboxWorkAvailable()
   * 
   * A) notifyOutboxWorkAvailable()
   * - Starts a background sync cycle after a successful local transaction commit, startup, or network reconnect.
   * - Does not make the UI wait for the sync result.
   * - Does not execute any domain mutations or send the whole database.
   * - Respects the current OutboxScheduler, priority, FIFO, and dependencies.
   * - Prevents concurrent sync cycles. Coalesces if one is already running.
   */
  async notifyOutboxWorkAvailable(): Promise<void> {
    if (this.backgroundSyncSuspensions > 0) return;
    if (this.isSyncing) {
      this.pendingWorkNotify = true;
      return;
    }

    this.isSyncing = true;
    this.activeSyncStartedAt = Date.now();
    this.activeSyncKind = 'background-sync';
    const workExecution = (async () => {
      try {
        do {
          this.pendingWorkNotify = false;
          await globalSyncEngine.synchronize();
        } while (this.pendingWorkNotify);
      } catch (err: any) {
        if (!err?.message?.includes('already in progress')) {
          console.warn('SyncBridge background sync error:', err);
        }
      } finally {
        this.isSyncing = false;
        this.activeSyncPromise = null;
        this.activeSyncStartedAt = null;
        this.activeSyncKind = null;
      }
    })();

    this.activeSyncPromise = workExecution;
    return workExecution;
  }

  /**
   * globalSyncBridge.requestManualSync()
   * 
   * B) requestManualSync()
   * Maintains manual Sync Now behavior:
   * 1. If background sync is currently running, gracefully awaits its completion
   * 2. resume eligible pending outbox
   * 3. push pending outbox commands
   * 4. pull remote changes
   * 5. apply remote changes locally safely
   */
  suspendBackgroundSync(): () => void {
    this.backgroundSyncSuspensions += 1;
    this.pendingWorkNotify = false;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.backgroundSyncSuspensions = Math.max(0, this.backgroundSyncSuspensions - 1);
    };
  }

  /** Clear coalesced runtime notifications after a successful idle engine reset. */
  resetRuntimeStateWhenIdle(): void {
    if (this.isSyncing || this.activeSyncPromise) throw new Error('SYNC_BRIDGE_BUSY');
    this.pendingWorkNotify = false;
  }

  async waitForIdle(timeoutMs = 15000): Promise<void> {
    const deadline = Date.now() + Math.max(1, timeoutMs);
    while (this.isSyncing) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw this.createIdleTimeoutError(Math.max(0, Date.now() - (deadline - Math.max(1, timeoutMs))));
      const active = this.activeSyncPromise;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        if (active) {
          await Promise.race([
            active.catch(() => undefined),
            new Promise<never>((_, reject) => {
              timeout = setTimeout(() => reject(this.createIdleTimeoutError(Math.max(0, Date.now() - (deadline - Math.max(1, timeoutMs))))), remaining);
            }),
          ]);
        } else {
          // Cover the short ownership hand-off where isSyncing is set before
          // an active promise is published, and detect a stuck flag as timeout.
          await new Promise<void>(resolve => {
            timeout = setTimeout(resolve, Math.min(25, remaining));
          });
        }
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    }
  }

  async requestManualSync(
    commandIds?: string[],
    idleTimeoutMs = 15000,
    allowDuringBackgroundSuspension = false
  ): Promise<{ pushed: number; pulled: number }> {
    // A repair owns the bridge while background sync is suspended. Reject
    // unrelated manual-sync requests during that window so another screen
    // cannot interleave a queue-wide sync between selected repair commands.
    if (this.backgroundSyncSuspensions > 0 && !allowDuringBackgroundSuspension) {
      throw new Error('SYNC_REPAIR_IN_PROGRESS: محرك المزامنة محجوز لإصلاح يوم العمل الحالي.');
    }
    // A manual/repair request must never wait forever behind a stalled cycle.
    // Repair of older offline queues can involve slow LTE/Supabase round trips,
    // so callers may request a longer bounded wait without weakening the
    // single-writer check or bypassing an active sync cycle.
    const safeIdleTimeoutMs = Math.max(1, Math.min(120000, Number(idleTimeoutMs) || 15000));
    await this.waitForIdle(safeIdleTimeoutMs);
    if (this.isSyncing) await this.waitForIdle(safeIdleTimeoutMs);
    if (this.isSyncing) throw new Error('SYNC_IDLE_TIMEOUT: تعذّر حجز محرك المزامنة بأمان.');

    this.isSyncing = true;
    this.activeSyncStartedAt = Date.now();
    this.activeSyncKind = commandIds ? 'scoped-manual-sync' : 'manual-sync';
    const syncExecution = (async () => {
      try {
        const scopedCommandIds = commandIds ? new Set(commandIds) : undefined;
        await globalSyncEngine.resumePendingOutbox(undefined, scopedCommandIds);
        const result = await globalSyncEngine.synchronize(scopedCommandIds);
        return result;
      } finally {
        this.isSyncing = false;
        this.activeSyncPromise = null;
        this.activeSyncStartedAt = null;
        this.activeSyncKind = null;

        // Preserve notifications received while manual sync owned the bridge.
        if (this.pendingWorkNotify) {
          this.pendingWorkNotify = false;
          this.notifyOutboxWorkAvailable().catch((err) => {
            console.warn('Background sync error after manual sync:', err);
          });
        }
      }
    })();

    this.activeSyncPromise = syncExecution;
    return syncExecution;
  }

  /**
   * globalSyncBridge.requestLatestDataReload()
   * 
   * C) requestLatestDataReload()
   * Must be PULL-ONLY.
   * - Does not start Push of outbox.
   * - Does not change, delete, or recreate the Outbox.
   * - Reads current lastAppliedChangeSequence.
   * - Fetches only new change_log from server.
   * - Applies changes locally via onDeltaApplied (applyRemoteChange).
   * - Cursor advancement and change application remain transactional.
   * - Cursor advances only after successful local application.
   * - No full hydration or full table refetching.
   * - Blocked if local_reset_completed marker is set.
   */
  async requestLatestDataReload(): Promise<{ pulled: number; needsReconciliation?: boolean }> {
    // If another sync cycle is active, gracefully await its completion instead of throwing
    while (this.isSyncing && this.activeSyncPromise) {
      try {
        await this.activeSyncPromise;
      } catch {}
    }

    this.isSyncing = true;
    this.activeSyncStartedAt = Date.now();
    this.activeSyncKind = 'pull-only-reload';
    const reloadExecution = (async () => {
      let pulledCount = 0;

      try {
        const initialSession = await authService.getCurrentSession();
        const activeAdminId = String((initialSession as any)?.userId ?? (initialSession as any)?.id ?? '');
        if (!activeAdminId) return { pulled: 0 };

        const assertStoredAccount = () => {
          const storage = (globalThis as any).localStorage;
          const raw = storage?.getItem?.('app_auth_session') ?? null;
          const stored = raw ? JSON.parse(raw) : null;
          if (String(stored?.userId || '') !== activeAdminId) {
            throw new Error('ACTIVE_ACCOUNT_CHANGED_DURING_PULL_ONLY_RELOAD');
          }
        };
        const assertActiveAccount = async () => {
          const session = await authService.getCurrentSession();
          const currentAdminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
          if (currentAdminId !== activeAdminId) {
            throw new Error('ACTIVE_ACCOUNT_CHANGED_DURING_PULL_ONLY_RELOAD');
          }
          assertStoredAccount();
        };

        // 1. Get current sequence cursor
        const syncState = (await localDb.getSyncState('global')) || {
          table: 'global',
          lastAppliedChangeSequence: 0,
          lastPulledAt: '',
        };

        // 2. Fetch remote change log from transport (pull-only)
        if (syncState.cloudResetPending) {
          return { pulled: 0 };
        }

        let cursor = syncState.lastAppliedChangeSequence || 0;

        // A reset must use the authoritative reconciliation flow before any deltas apply.
        while (true) {
          await assertActiveAccount();
          const pullRes = await (globalSyncEngine as any).transport.pullChanges(cursor, 500);
          // A response fetched under a different account must never be applied locally.
          await assertActiveAccount();

          if (
            syncState.status === 'RECONCILIATION_REQUIRED' ||
            syncState.reconciliationRequired === true ||
            pullRes.serverResetGeneration === undefined ||
            syncState.resetGeneration === undefined ||
            pullRes.serverResetGeneration !== syncState.resetGeneration
          ) {
            return { pulled: pulledCount, needsReconciliation: true };
          }

          const sortedChanges = [...pullRes.changes].sort((a, b) => a.sequenceId - b.sequenceId);
          const reportedPageCursor = pullRes.latestSequence;
          const pageCursor = reportedPageCursor === undefined || reportedPageCursor === null
            ? (sortedChanges.length > 0 ? sortedChanges[sortedChanges.length - 1].sequenceId : cursor)
            : Number(reportedPageCursor);
          if (!Number.isSafeInteger(pageCursor) || pageCursor < cursor) {
            throw new Error('CHANGE_LOG_PULL_INVALID_LATEST_SEQUENCE: invalid server scan cursor');
          }
          if (sortedChanges.some((change, index) =>
            !Number.isSafeInteger(change.sequenceId) ||
            change.sequenceId <= cursor ||
            change.sequenceId > pageCursor ||
            (index > 0 && change.sequenceId <= sortedChanges[index - 1].sequenceId)
          )) {
            throw new Error('CHANGE_LOG_PULL_INVALID_SEQUENCE: returned page is not strictly ordered within cursor');
          }
          if (pageCursor === cursor) {
            if (sortedChanges.length > 0) {
              throw new Error('CHANGE_LOG_PULL_INVALID_SEQUENCE: changes returned without cursor progress');
            }
            break;
          }

          const pulledAt = new Date().toISOString();
          const nextState = {
            ...syncState,
            lastAppliedChangeSequence: pageCursor,
            lastPulledAt: pulledAt,
          };
          if (sortedChanges.length > 0) {
            await localDb.runTransaction(['kvStore', 'syncState'], 'readwrite', (tx) => {
              for (const change of sortedChanges) {
                assertStoredAccount();
                if (globalSyncEngine.onDeltaApplied) globalSyncEngine.onDeltaApplied(change, tx);
                else applyRemoteChange(change, tx);
                assertStoredAccount();
              }
              assertStoredAccount();
              localDb.setSyncStateWithTx(tx, nextState);
            });
          } else {
            // The server scanned a page containing only other admins' purchase
            // changes. Commit its scan cursor so later visible changes aren't starved.
            await assertActiveAccount();
            await localDb.runTransaction(['syncState'], 'readwrite', (tx) => {
              assertStoredAccount();
              localDb.setSyncStateWithTx(tx, nextState);
            });
          }

          pulledCount += sortedChanges.length;
          cursor = pageCursor;
        }
        return { pulled: pulledCount };
      } catch (error) {
        // A failed pull is not an empty successful feed. Preserve the cursor and
        // expose stale state so the next visible/reconnect cycle can retry safely.
        try {
          const currentState = await localDb.getSyncState('global');
          if (currentState?.status !== 'RECONCILIATION_REQUIRED' && currentState?.reconciliationRequired !== true) {
            await localDb.setSyncState({
              ...(currentState || { table: 'global', lastAppliedChangeSequence: 0, lastPulledAt: '' }),
              status: 'STALE',
            });
          }
        } catch (checkpointError) {
          console.warn('Failed to persist stale state after pull-only reload failure:', checkpointError);
        }
        throw error;
      } finally {
        this.isSyncing = false;
        this.activeSyncPromise = null;
        this.activeSyncStartedAt = null;
        this.activeSyncKind = null;

        // A local transaction may commit while pull-only reload owns the bridge.
        // notifyOutboxWorkAvailable coalesces that request into pendingWorkNotify;
        // drain it after releasing the pull lock so the push is not silently lost.
        if (this.pendingWorkNotify) {
          this.pendingWorkNotify = false;
          this.notifyOutboxWorkAvailable().catch((err) => {
            console.warn('Background sync error after pull-only reload:', err);
          });
        }
      }
    })();

    this.activeSyncPromise = reloadExecution;
    return reloadExecution;
  }

  /**
   * Helper to inspect syncing state.
   */
  getIsSyncing(): boolean {
    return this.isSyncing;
  }
}

export const globalSyncBridge = new SyncBridge();
