/**
 * Offline Sync Engine, Outbox Queue, Retry Policy, and Sync Transport
 */

import { ID } from '../../types/common';
import { installSyncDiagnosticGlobalHandlers, recordSyncDiagnosticEvent } from './syncDiagnosticJournal';

installSyncDiagnosticGlobalHandlers();
import { localDb, OutboxRecord, SyncHistoryRecord, LocalDbObjectStoreName } from '../localDb/localDb';
import { authService } from '../../services/auth/authService';
import {
  clearTransientBinCredential,
  getTransientBinCredential,
  isBinRequiredOutboxCommand,
  isPaymentProofRequiredOutboxCommand,
  isPaymentOutboxCommandType,
  hasVerifiedPaymentRetryAuthorization,
  redactAuthorizationSecretsFromPayload,
  redactBinCredentialFromPayload,
} from './binAuthorization';
import {
  OutboxScheduler,
  extractCommandDependencies,
  detectCycles,
  sortReadyCommands,
  SchedulerResult,
} from './outboxScheduler';

export * from './outboxScheduler';

export type SyncErrorClass =
  | 'NETWORK'
  | 'AUTHENTICATION'
  | 'AUTHORIZATION'
  | 'VALIDATION'
  | 'CONFLICT'
  | 'DATABASE_CONSTRAINT'
  | 'NOT_FOUND'
  | 'MISSING_BUSINESS_DAY'
  | 'ACCOUNT_SCOPE'
  | 'BUSINESS_RULE'
  | 'SERVER'
  | 'RPC'
  | 'UNKNOWN';

export type FailureStage =
  | 'LOCAL'
  | 'OUTBOX'
  | 'TRANSPORT'
  | 'LOCAL_GUARD'
  | 'RPC'
  | 'REMOTE_EXECUTION'
  | 'APPLY_REMOTE_CHANGE';

export interface StructuredErrorClassification {
  errorClass: SyncErrorClass;
  failureStage: FailureStage;
  retryEligible: boolean;
  httpStatus?: number;
  postgresSqlstate?: string;
  constraintName?: string;
  errorDetails?: string;
  errorHint?: string;
}

export function isRetryEligible(errorClass?: SyncErrorClass): boolean {
  switch (errorClass) {
    case 'NETWORK':
    case 'SERVER':
    case 'RPC':
      return true;
    case 'ACCOUNT_SCOPE':
    case 'AUTHENTICATION':
    case 'AUTHORIZATION':
    case 'VALIDATION':
    case 'CONFLICT':
    case 'DATABASE_CONSTRAINT':
    case 'NOT_FOUND':
    case 'BUSINESS_RULE':
    case 'UNKNOWN':
    default:
      return false;
  }
}

export function classifySyncError(response: Partial<SyncCommandResponse>): StructuredErrorClassification {
  if (response.errorClass) {
    const errorClass = response.errorClass;
    const failureStage = response.failureStage || (errorClass === 'DATABASE_CONSTRAINT' ? 'REMOTE_EXECUTION' : 'RPC');
    return {
      errorClass,
      failureStage,
      retryEligible: isRetryableOutboxError(`${errorClass}: HTTP ${response.httpStatus ?? ''} SQLSTATE ${response.postgresSqlstate ?? ''} ${response.error || response.errorDetails || ''}`),
      httpStatus: response.httpStatus,
      postgresSqlstate: response.postgresSqlstate,
      constraintName: response.constraintName,
      errorDetails: response.errorDetails,
      errorHint: response.errorHint,
    };
  }

  const code = response.code;
  const sqlstate = response.postgresSqlstate;
  const status = response.httpStatus;
  const err = (response.error || '').toLowerCase();

  // 1. PostgreSQL SQLSTATE classification
  if (sqlstate) {
    if (sqlstate.startsWith('23')) {
      return {
        errorClass: 'DATABASE_CONSTRAINT',
        failureStage: 'REMOTE_EXECUTION',
        retryEligible: false,
        httpStatus: status,
        postgresSqlstate: sqlstate,
        constraintName: response.constraintName,
        errorDetails: response.errorDetails,
        errorHint: response.errorHint,
      };
    }
    if (sqlstate.startsWith('08') || sqlstate === '57P01') {
      return {
        errorClass: 'NETWORK',
        failureStage: 'TRANSPORT',
        retryEligible: true,
        httpStatus: status,
        postgresSqlstate: sqlstate,
      };
    }
  }

  if (
    sqlstate === 'P0409' ||
    code === 'P0409' ||
    code === 'CUSTOMER_PHONE_IDENTITY_REVIEW_REQUIRED' ||
    code === 'CUSTOMER_IDENTITY_REVIEW_REQUIRED' ||
    err.includes('customer_phone_identity_review_required') ||
    err.includes('customer_identity_review_required')
  ) {
    return {
      errorClass: 'CONFLICT',
      failureStage: 'REMOTE_EXECUTION',
      retryEligible: false,
      httpStatus: status || 409,
      postgresSqlstate: sqlstate,
    };
  }

  // 2. Structured Code classification
  if (code === 'DATABASE_CONSTRAINT') {
    return {
      errorClass: 'DATABASE_CONSTRAINT',
      failureStage: 'REMOTE_EXECUTION',
      retryEligible: false,
      httpStatus: status,
      postgresSqlstate: sqlstate,
      constraintName: response.constraintName,
    };
  }

  if (code === 'MISSING_BUSINESS_DAY') {
    return { errorClass: 'MISSING_BUSINESS_DAY', failureStage: 'REMOTE_EXECUTION', retryEligible: false, httpStatus: status, postgresSqlstate: sqlstate };
  }

  if (code === 'NOT_FOUND') {
    return { errorClass: 'NOT_FOUND', failureStage: 'REMOTE_EXECUTION', retryEligible: false, httpStatus: status, postgresSqlstate: sqlstate };
  }

  if (code === 'BUSINESS_RULE') {
    return { errorClass: 'BUSINESS_RULE', failureStage: 'REMOTE_EXECUTION', retryEligible: false, httpStatus: status, postgresSqlstate: sqlstate };
  }

  if (code === 'VALIDATION_ERROR' || code === 'INVALID_PAYLOAD') {
    return {
      errorClass: 'VALIDATION',
      failureStage: 'RPC',
      retryEligible: false,
      httpStatus: status,
    };
  }

  if (code === 'AUTH_REQUIRED' || code === 'AUTH_TOKEN_MISSING' || status === 401) {
    return {
      errorClass: 'AUTHENTICATION',
      failureStage: 'RPC',
      retryEligible: false,
      httpStatus: status || 401,
    };
  }

  if (code === 'FORBIDDEN' || status === 403) {
    return {
      errorClass: 'AUTHORIZATION',
      failureStage: 'RPC',
      retryEligible: false,
      httpStatus: status || 403,
    };
  }

  if (code === 'IDEMPOTENCY_CONFLICT' || code === 'VERSION_CONFLICT' || status === 409) {
    return {
      errorClass: 'CONFLICT',
      failureStage: 'RPC',
      retryEligible: false,
      httpStatus: status || 409,
    };
  }

  if (status && status >= 500 && status < 600) {
    return {
      errorClass: 'SERVER',
      failureStage: 'RPC',
      retryEligible: true,
      httpStatus: status,
    };
  }

  // 3. Fallback text parsing
  if (err.includes('constraint') || err.includes('foreign key') || err.includes('unique constraint') || err.includes('23503') || err.includes('23505')) {
    return {
      errorClass: 'DATABASE_CONSTRAINT',
      failureStage: 'REMOTE_EXECUTION',
      retryEligible: false,
      httpStatus: status,
      postgresSqlstate: sqlstate,
      constraintName: response.constraintName,
    };
  }

  if (err.includes('validation') || err.includes('invalid') || err.includes('malformed')) {
    return {
      errorClass: 'VALIDATION',
      failureStage: 'RPC',
      retryEligible: false,
      httpStatus: status,
    };
  }

  if (err.includes('forbidden') || err.includes('lacks required permission') || err.includes('account is inactive') || err.includes('not a registered admin')) {
    return {
      errorClass: 'AUTHORIZATION',
      failureStage: 'RPC',
      retryEligible: false,
      httpStatus: status || 403,
    };
  }

  if (err.includes('auth_token_missing') || err.includes('unauthorized') || err.includes('authentication required') || err.includes('jwt')) {
    return {
      errorClass: 'AUTHENTICATION',
      failureStage: 'RPC',
      retryEligible: false,
      httpStatus: status || 401,
    };
  }

  if (err.includes('load failed') || err.includes('network') || err.includes('failed to fetch') || err.includes('timeout') || err.includes('econnrefused')) {
    return {
      errorClass: 'NETWORK',
      failureStage: 'TRANSPORT',
      retryEligible: true,
      httpStatus: status,
    };
  }

  return {
    errorClass: 'UNKNOWN',
    failureStage: 'RPC',
    retryEligible: false,
    httpStatus: status,
  };
}

export interface SyncCommandRequest {
  commandId: ID;
  commandType: string;
  payload: unknown;
  expectedVersion?: number;
  deviceId: ID;
  actorAdminId: ID;
  resetGeneration?: number;
}

export function containsNonUuidIdentity(payload: any): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const fieldsToCheck = ['orderItemId', 'deviceTypeId', 'itemId'];
  for (const field of fieldsToCheck) {
    if (payload[field] && typeof payload[field] === 'string') {
      const val = payload[field];
      if (val.startsWith('dev-') || val.startsWith('cust-')) {
        return true;
      }
    }
  }
  return false;
}

export function isAuthOrNetworkError(error?: string): boolean {
  if (!error) return false;
  const lower = error.toLowerCase();
  return (
    lower.includes('auth_token_missing') ||
    lower.includes('unauthorized') ||
    lower.includes('unauthorized_anonymous') ||
    lower.includes('authentication required') ||
    lower.includes('authentication') ||
    lower.includes('auth_required') ||
    lower.includes('forbidden') ||
    lower.includes('jwt') ||
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('network') ||
    lower.includes('load failed') ||
    lower.includes('failed to fetch') ||
    lower.includes('timeout') ||
    lower.includes('abort')
  );
}

export function isRetryableOutboxError(error?: string): boolean {
  if (!error) return false;
  const lower = error.trim().toLowerCase();
  if (
    /HTTP\s*(?:400|403|404|405|409|410|413|415|422|424|451)|STATUS\s*(?:400|403|404|405|409|410|413|415|422|424|451)|\b(?:400|403|404|405|409|410|413|415|422|424|451)\b|PGRST202|PGRST204|42883|SQLSTATE\s*(?:22|23|42)\d{3}|forbidden|permission denied|insufficient privileges|row.level security|\bRLS\b/i.test(lower)
  ) return false;
  const separator = lower.indexOf(':');
  if (separator > 0) {
    const errorClass = lower.slice(0, separator).trim().toUpperCase();
    const knownClasses = [
      'NETWORK', 'AUTHENTICATION', 'AUTHORIZATION', 'VALIDATION',
      'CONFLICT', 'DATABASE_CONSTRAINT', 'NOT_FOUND', 'MISSING_BUSINESS_DAY',
      'BUSINESS_RULE', 'SERVER', 'RPC', 'LOCAL', 'UNKNOWN',
    ];
    if (knownClasses.includes(errorClass)) {
      if (errorClass === 'NETWORK') return true;
      if (errorClass === 'AUTHENTICATION') {
        if (/HTTP\s*403|\b403\b|SQLSTATE\s*42501|forbidden|permission denied|insufficient privileges|row.level security|\bRLS\b/i.test(lower)) {
          return false;
        }
        return /HTTP\s*401|\b401\b|SQLSTATE\s*28000|jwt.*expired|token.*expired|session.*expired|auth_token_missing|refresh token/i.test(lower);
      }
      if (errorClass === 'SERVER' || errorClass === 'RPC') {
        // Missing endpoints, invalid requests, authorization, SQL validation,
        // and integrity failures are permanent until code/data is corrected.
        if (
          /HTTP\s*(?:400|401|403|404|405|409|410|413|415|422|424|451)|STATUS\s*(?:400|401|403|404|405|409|410|413|415|422|424|451)|\b(?:400|401|403|404|405|409|410|413|415|422|424|451)\b|PGRST202|PGRST204|42883|SQLSTATE\s*(?:22|23|28|42)\d{3}/i.test(lower)
        ) return false;
        return /HTTP\s*(?:408|429|500|502|503|504)|STATUS\s*(?:408|429|500|502|503|504)|\b(?:408|429|500|502|503|504)\b|SQLSTATE\s*(?:40001|40P01)|statement timeout|query timeout|temporarily unavailable|internal server error|connection reset|server closed connection|load failed|failed to fetch|network|timeout/i.test(lower);
      }
      return false;
    }
  }
  return (
    lower.includes('auth_token_missing') ||
    lower.includes('auth_required') ||
    lower.includes('unauthorized') ||
    /\b401\b|jwt.*expired|token.*expired|session.*expired|refresh token/i.test(lower) ||
    lower.includes('network') ||
    lower.includes('load failed') ||
    lower.includes('failed to fetch') ||
    lower.includes('connection reset') ||
    lower.includes('temporarily unavailable') ||
    lower.includes('service unavailable') ||
    lower.includes('server error') ||
    lower.includes('timeout')
  );
}

/**
 * Only transport-level failures are eligible for transport-only recovery paths.
 * Legacy builds stored Safari's generic "Load failed" without a class; keep that
 * exact legacy signature recoverable while never replaying idempotency conflicts,
 * validation failures, authorization failures, or unknown local/RPC outcomes.
 */
export function isSafeTransportRetryError(error?: string): boolean {
  const normalized = String(error || '').trim().toLowerCase();
  if (!normalized) return false;

  const prefix = normalized.match(/^([a-z_]+):/);
  if (prefix) {
    return ['NETWORK', 'TRANSPORT'].includes(prefix[1].toUpperCase());
  }

  return normalized === 'load failed' ||
    normalized.includes('failed to fetch') ||
    normalized.includes('network request failed') ||
    normalized.includes('network error') ||
    normalized.includes('connection reset') ||
    normalized.includes('connection lost') ||
    normalized.includes('econnrefused') ||
    normalized.includes('timeout');
}

export function isMissingBusinessDayError(error?: string): boolean {
  const normalized = String(error || '').trim();
  return normalized === 'MISSING_BUSINESS_DAY' ||
    normalized.startsWith('MISSING_BUSINESS_DAY:') ||
    /business day not found|orders_day_id_fkey|missing business day/i.test(normalized);
}

export interface SyncCommandResponse {
  success: boolean;
  error?: string;
  code?: string;
  serverVersion?: number;
  result?: unknown;
  errorClass?: SyncErrorClass;
  failureStage?: FailureStage;
  rpcReached?: boolean;
  httpStatus?: number;
  postgresSqlstate?: string;
  constraintName?: string;
  errorDetails?: string;
  errorHint?: string;
}

export interface ChangeLogEntry {
  sequenceId: number;
  entityType: string;
  entityId: ID;
  action: 'INSERT' | 'UPDATE' | 'DELETE' | 'TOMBSTONE';
  payload: unknown;
  version?: number;
  changedAt: string;
}

export interface SyncPullResponse {
  changes: ChangeLogEntry[];
  /**
   * Last global sequence scanned by this page. It may exceed the last visible
   * change when tenant-filtered purchase rows are omitted; callers must persist
   * this cursor even when the visible changes array is empty.
   */
  latestSequence: number;
  serverResetGeneration?: number;
}

export type SyncEvent =
  | { type: 'sync_started'; timestamp: string }
  | { type: 'command_attempt_started'; commandId: ID; attemptCount: number; groupId?: string; timestamp: string }
  | { type: 'command_status_changed'; commandId: ID; groupId?: string; newState: string; error?: string; timestamp: string }
  | { type: 'rpc_started'; commandId: ID; groupId?: string; timestamp: string }
  | { type: 'rpc_finished'; commandId: ID; groupId?: string; success: boolean; rpcReached: 'YES' | 'NO' | 'UNKNOWN'; timestamp: string }
  | { type: 'command_failed'; commandId: ID; groupId?: string; error: string; timestamp: string }
  | { type: 'order_number_reassigned'; orderId: ID; oldNumber: number; newNumber: number; timestamp: string }
  | { type: 'command_blocked'; commandId: ID; dependencies: ID[]; reason?: string; timestamp: string }
  | { type: 'command_unblocked'; commandId: ID; timestamp: string }
  | { type: 'sync_finished'; pushed: number; pulled: number; timestamp: string }
  | { type: 'sync_history_cleared'; timestamp: string };

export class SyncEventEmitter {
  private listeners: ((event: SyncEvent) => void)[] = [];
  subscribe(listener: (event: SyncEvent) => void) {
    this.listeners.push(listener);
    return () => { this.listeners = this.listeners.filter(l => l !== listener); };
  }
  emit(event: SyncEvent) {
    recordSyncDiagnosticEvent(event);
    this.listeners.forEach(l => l(event));
  }
}

export const syncEventEmitter = new SyncEventEmitter();

export interface ServerSyncTransport {
  pushCommand(req: SyncCommandRequest): Promise<SyncCommandResponse>;
  pullChanges(cursor: number, limit?: number): Promise<SyncPullResponse>;
}

export class MockServerSyncTransport implements ServerSyncTransport {
  private changeLog: ChangeLogEntry[] = [];
  private processedCommands = new Map<ID, { payload: unknown; result: SyncCommandResponse }>();
  private currentSequence = 0;

  async pushCommand(req: SyncCommandRequest): Promise<SyncCommandResponse> {
    const existing = this.processedCommands.get(req.commandId);
    if (existing) {
      if (JSON.stringify(existing.payload) !== JSON.stringify(req.payload)) {
        return { success: false, error: 'Idempotency payload conflict', code: 'IDEMPOTENCY_CONFLICT', rpcReached: true };
      }
      return existing.result;
    }

    const result: SyncCommandResponse = { success: true, serverVersion: (req.expectedVersion || 0) + 1, rpcReached: true };
    this.processedCommands.set(req.commandId, { payload: req.payload, result });

    // Append to changelog
    this.currentSequence += 1;
    this.changeLog.push({
      sequenceId: this.currentSequence,
      entityType: req.commandType,
      entityId: req.commandId,
      action: 'INSERT',
      payload: req.payload,
      changedAt: new Date().toISOString(),
    });

    return result;
  }

  async pullChanges(cursor: number, limit?: number): Promise<SyncPullResponse> {
    const maxLimit = limit !== undefined ? Math.min(Math.max(1, limit), 500) : 500;
    const relevant = this.changeLog.filter(c => c.sequenceId > cursor).slice(0, maxLimit);
    return {
      changes: relevant,
      // Match the production RPC contract: this is the last sequence scanned
      // in this page, not the global high-water mark beyond any remaining page.
      latestSequence: relevant.length > 0 ? relevant[relevant.length - 1].sequenceId : cursor,
      serverResetGeneration: 1,
    };
  }
}

const getActiveAdminIdForSync = (): string | undefined => {
  try {
    const storage = (globalThis as any).localStorage;
    const raw = storage?.getItem?.('app_auth_session') ?? null;
    const session = raw ? JSON.parse(raw) : null;
    return typeof session?.userId === 'string' && session.userId ? session.userId : undefined;
  } catch { return undefined; }
};

const isPurchaseOutboxCommand = (type: string): boolean => type.startsWith('SAVE_PURCHASE_') || type === 'MARK_PURCHASE_ORDER_PAID';

const isRejectedPurchaseCommandFromMissingDispatcher = (item: OutboxRecord): boolean => {
  if (!isPurchaseOutboxCommand(item.commandType)) return false;
  const error = String(item.lastError || '');
  const match = error.match(/Unknown Canonical Command Type:\s*([A-Z0-9_]+)/i);
  // Only recover the exact command that the old server dispatcher rejected.
  // The RPC raises this before any purchase write or processed-command record.
  return match?.[1] === item.commandType;
};

export class SyncEngine {
  private isSyncing = false;
  private diagnosticStage = 'idle';
  private diagnosticCommandId: ID | null = null;
  private diagnosticStageStartedAt: number | null = null;
  private diagnosticLastProgressAt: number | null = null;
  private diagnosticDetail: string | null = null;

  /** Reset only in-memory runtime diagnostics while the engine is idle. */
  resetRuntimeDiagnosticsWhenIdle(): void {
    if (this.isSyncing) throw new Error('SYNC_ENGINE_BUSY');
    this.diagnosticStage = 'idle';
    this.diagnosticCommandId = null;
    this.diagnosticStageStartedAt = null;
    this.diagnosticLastProgressAt = null;
    this.diagnosticDetail = null;
  }

  getDiagnostics(): { isSyncing: boolean; stage: string; commandId: ID | null; stageAgeMs: number | null; lastProgressAt: string | null; detail: string | null } {
    return {
      isSyncing: this.isSyncing,
      stage: this.diagnosticStage,
      commandId: this.diagnosticCommandId,
      stageAgeMs: this.diagnosticStageStartedAt === null ? null : Math.max(0, Date.now() - this.diagnosticStageStartedAt),
      lastProgressAt: this.diagnosticLastProgressAt === null ? null : new Date(this.diagnosticLastProgressAt).toISOString(),
      detail: this.diagnosticDetail,
    };
  }

  private markDiagnosticStage(stage: string, commandId: ID | null = null, detail: string | null = null): void {
    this.diagnosticStage = stage;
    this.diagnosticCommandId = commandId;
    this.diagnosticDetail = detail;
    this.diagnosticStageStartedAt = Date.now();
    this.diagnosticLastProgressAt = this.diagnosticStageStartedAt;
    // Persist only coarse phase boundaries. Per-item progress uses the in-memory
    // updater below so diagnostics cannot turn a large queue into synchronous
    // localStorage JSON parse/stringify work on every item.
    recordSyncDiagnosticEvent({ type: 'sync_diagnostic_stage', stage, commandId, timestamp: new Date(this.diagnosticStageStartedAt).toISOString() } as any);
  }

  private updateDiagnosticProgress(stage: string, commandId: ID | null, detail: string | null): void {
    this.diagnosticStage = stage;
    this.diagnosticCommandId = commandId;
    this.diagnosticDetail = detail;
    this.diagnosticLastProgressAt = Date.now();
  }
  public onAuthoritativeReset?: () => void;
  public onDeltaApplied?: (change: ChangeLogEntry, tx?: IDBTransaction) => void;
  /** Reconcile server-canonical identifiers before dependent outbox commands are scheduled. */
  public onCommandAccepted?: (command: OutboxRecord, response: SyncCommandResponse) => Promise<void> | void;

  constructor(private transport: ServerSyncTransport) {}

  private async persistCommandState(
    item: OutboxRecord,
    history: SyncHistoryRecord,
    extraStores: LocalDbObjectStoreName[] = [],
    extraWork?: (tx: IDBTransaction) => void
  ): Promise<void> {
    const stores = Array.from(new Set<LocalDbObjectStoreName>([...extraStores, 'outbox', 'syncHistory']));
    await localDb.runTransaction(stores, 'readwrite', (tx) => {
      if (extraWork) extraWork(tx);
      localDb.saveOutboxWithTx(tx, item);
      localDb.saveHistoryWithTx(tx, history);
    });
  }

  async queueCommand(
    commandId: ID,
    commandType: string,
    aggregateType: string,
    aggregateId: ID,
    payload: unknown,
    deviceId: ID,
    actorAdminId: ID,
    expectedVersion?: number,
    options?: {
      priority?: number;
      dependencyCommandId?: ID;
      dependencyCommandIds?: ID[];
      dependencies?: ID[];
      groupId?: string;
    }
  ): Promise<void> {
    const p = payload as any;
    const dependencyCommandId = options?.dependencyCommandId || p?.dependencyCommandId;
    const dependencyCommandIds = options?.dependencyCommandIds || p?.dependencyCommandIds;
    const dependencies = options?.dependencies || p?.dependencies;
    const priority = options?.priority !== undefined ? options.priority : p?.priority;
    const groupId = options?.groupId || p?.groupId;

    const syncState = await localDb.getSyncState('global');
    let currentGen = syncState?.resetGeneration;
    let status: 'pending' | 'PENDING_RECONCILIATION' = 'pending';

    if (syncState?.cloudResetPending) {
      // The cloud was intentionally reset while the local operational dataset was
      // preserved. New local mutations remain safely queued, but no automatic
      // upload is permitted until an explicit Local -> Online replacement.
      currentGen = -1;
      status = 'PENDING_RECONCILIATION';
    } else if (syncState?.status === 'RECONCILIATION_REQUIRED' || syncState?.reconciliationRequired || currentGen === undefined) {
      currentGen = -1;
      status = 'PENDING_RECONCILIATION';
    }

    const record: OutboxRecord = {
      commandId,
      commandType,
      aggregateType,
      aggregateId,
      payload: { ...(p || {}), resetGeneration: currentGen },
      expectedVersion,
      createdAt: localDb.getNextOutboxTimestamp(),
      deviceId,
      actorAdminId,
      status,
      retryCount: 0,
      groupId,
      dependencyCommandId,
      dependencyCommandIds,
      dependencies,
      priority,
      resetGeneration: currentGen,
    };
    const history: SyncHistoryRecord = {
      historyId: commandId,
      commandId,
      groupId,
      commandType,
      entityType: aggregateType,
      entityId: aggregateId,
      state: 'PENDING',
      createdAt: record.createdAt,
      updatedAt: record.createdAt,
      attemptCount: 0,
      dependencyCommandId,
      dependencyCommandIds,
      dependencies,
      priority,
    };
    await localDb.runTransaction(['outbox', 'syncHistory'], 'readwrite', (tx) => {
      localDb.saveOutboxWithTx(tx, record);
      localDb.saveHistoryWithTx(tx, history);
    });

    syncEventEmitter.emit({
      type: 'command_status_changed',
      commandId,
      groupId,
      newState: 'PENDING',
      timestamp: new Date().toISOString(),
    });
  }

  async resumePendingOutbox(activeAdminId: string | undefined = getActiveAdminIdForSync(), commandIds?: ReadonlySet<ID>): Promise<number> {
    if (!activeAdminId) return 0;
    const outboxItems = (await localDb.listOutbox()).filter(item => item.actorAdminId === activeAdminId);
    let count = 0;
    for (const item of outboxItems) {
      if (commandIds && !commandIds.has(item.commandId)) continue;

      // Dependency-blocked commands are already scheduler candidates. Re-queuing
      // them here only causes a PENDING write followed by an identical BLOCKED
      // write on every sync cycle; let the scheduler re-evaluate them in place.
      const paymentCommand = isPaymentOutboxCommandType(item.commandType);
      const retryableConflict = item.status === 'conflict' &&
        (isRetryableOutboxError(item.lastError) || hasVerifiedPaymentRetryAuthorization(item));
      const retryableRejected = item.status === 'rejected' && (
        isRetryableOutboxError(item.lastError) || hasVerifiedPaymentRetryAuthorization(item) ||
        isRejectedPurchaseCommandFromMissingDispatcher(item)
      );
      const mayResume = item.status === 'syncing' || retryableConflict || retryableRejected;
      const needsPaymentHistory = paymentCommand &&
        (item.status === 'pending' || item.status === 'blocked');
      if (!mayResume && !needsPaymentHistory) continue;

      const history = await localDb.getHistoryByCommandId(item.commandId);
      const paymentProofRequired = paymentCommand &&
        isPaymentProofRequiredOutboxCommand(item, history?.attemptCount);
      if (
        mayResume &&
        !isBinRequiredOutboxCommand(item) &&
        !paymentProofRequired
      ) {
        const absenceAlreadyVerified = /^PAYMENT_ABSENCE_VERIFIED:/i.test(String(item.lastError || ''));
        const requiresPaymentProof = isPaymentOutboxCommandType(item.commandType) && !absenceAlreadyVerified && (
          item.status === 'syncing' ||
          ((item.status === 'rejected' || item.status === 'conflict') && isRetryableOutboxError(item.lastError))
        );
        const resumedError = requiresPaymentProof
          ? 'PAYMENT_PROOF_REQUIRED: ' + (item.lastError || 'An earlier payment attempt was interrupted; verify the server before retry.')
          : absenceAlreadyVerified
            ? item.lastError
            : undefined;
        const nextItem: OutboxRecord = {
          ...item,
          status: 'pending',
          lastError: resumedError,
        };
        const nextHistory = history ? {
          ...history,
          state: 'PENDING' as const,
          errorClass: undefined,
          errorMessage: resumedError,
          errorDetails: undefined,
          errorHint: undefined,
          failureStage: undefined,
          retryEligible: undefined,
          updatedAt: new Date().toISOString(),
        } : null;
        await localDb.runTransaction(['outbox', 'syncHistory'], 'readwrite', (tx) => {
          localDb.saveOutboxWithTx(tx, nextItem);
          if (nextHistory) localDb.saveHistoryWithTx(tx, nextHistory);
        });
        syncEventEmitter.emit({
          type: 'command_status_changed',
          commandId: item.commandId,
          groupId: item.groupId,
          newState: 'PENDING',
          timestamp: new Date().toISOString(),
        });
        count++;
      }
    }
    return count;
  }

  async synchronize(commandIds?: ReadonlySet<ID>): Promise<{ pushed: number; pulled: number }> {
    if (this.isSyncing) {
      throw new Error('Sync cycle already in progress');
    }

    this.isSyncing = true;
    this.markDiagnosticStage('sync.start');
    const activeAdminId = getActiveAdminIdForSync();
    const assertSyncAccount = async () => {
      if (!activeAdminId || getActiveAdminIdForSync() !== activeAdminId) {
        throw new Error('ACTIVE_ACCOUNT_CHANGED_DURING_SYNC');
      }
      // In every non-test runtime, verify the actual authenticated admin, not
      // just the cached app session. Unit tests use explicit local session fixtures.
      if (import.meta.env.MODE !== 'test') {
        const session = await authService.getCurrentSession();
        const authenticatedAdminId = String((session as any)?.userId ?? (session as any)?.id ?? '');
        if (authenticatedAdminId !== activeAdminId || getActiveAdminIdForSync() !== activeAdminId) {
          throw new Error('ACTIVE_ACCOUNT_CHANGED_DURING_SYNC');
        }
      }
    };
    // This prevents a response from being applied after a local account switch.
    // It does not partition the server change feed by tenant: that requires owner
    // metadata on canonical entities and server-side filtering in pull_canonical_changes.
    const pullForActiveAccount = async (cursor: number, limit?: number): Promise<SyncPullResponse> => {
      await assertSyncAccount();
      const response = await this.transport.pullChanges(cursor, limit);
      // Do not apply a page fetched while the signed-in account changed in flight.
      await assertSyncAccount();
      return response;
    };
    syncEventEmitter.emit({ type: 'sync_started', timestamp: new Date().toISOString() });
    let pushedCount = 0;
    let pulledCount = 0;

    try {
      // A sync without a verified active administrator must not read or write tenant data.
      if (!activeAdminId) {
        syncEventEmitter.emit({ type: 'sync_finished', pushed: 0, pulled: 0, timestamp: new Date().toISOString() });
        return { pushed: 0, pulled: 0 };
      }

      // An intentional cloud reset creates a deliberate one-way safety barrier:
      // keep the local dataset authoritative and block both push and pull until the
      // user explicitly performs Local -> Online replacement. Keep this read inside
      // the try/finally so an IndexedDB failure cannot leave the engine permanently locked.
      this.markDiagnosticStage('sync.read_cloud_reset_state');
      const cloudResetState = await localDb.getSyncState('global');
      if (cloudResetState?.cloudResetPending || cloudResetState?.status === 'INITIALIZING') {
        // An interrupted or active bootstrap is a hard local barrier. Never run
        // reconciliation against a partially installed snapshot.
        syncEventEmitter.emit({ type: 'sync_finished', pushed: 0, pulled: 0, timestamp: new Date().toISOString() });
        return { pushed: 0, pulled: 0 };
      }

      // 0. Preflight Pull & Reset Generation Reconciliation (Must run before pushing outbox commands)
      this.markDiagnosticStage('sync.read_local_sync_state');
      const syncState = (await localDb.getSyncState('global')) || {
        table: 'global',
        lastAppliedChangeSequence: 0,
        lastPulledAt: '',
        resetGeneration: -1,
        status: 'RECONCILIATION_REQUIRED',
        reconciliationRequired: true,
      };

      let pullRes;
      try {
        this.markDiagnosticStage('sync.preflight_pull');
        pullRes = await pullForActiveAccount(syncState.lastAppliedChangeSequence);
      } catch (pullTransportErr) {
        if (String((pullTransportErr as any)?.message || pullTransportErr).includes('ACTIVE_ACCOUNT_CHANGED_DURING_SYNC')) throw pullTransportErr;
        console.warn('Transport pull failed during sync preflight:', pullTransportErr);
        // A transport failure is not an empty feed and must not leave the UI
        // claiming that a previously-ready device is still fully synchronized.
        try {
          const currentState = await localDb.getSyncState('global');
          if (currentState?.status !== 'RECONCILIATION_REQUIRED' && currentState?.reconciliationRequired !== true) {
            await localDb.setSyncState({
              ...(currentState || { table: 'global', lastAppliedChangeSequence: 0, lastPulledAt: '' }),
              status: 'STALE',
            });
          }
        } catch (checkpointError) {
          console.warn('Failed to persist stale sync status after preflight failure:', checkpointError);
        }
        syncEventEmitter.emit({ type: 'sync_finished', pushed: 0, pulled: 0, timestamp: new Date().toISOString() });
        return { pushed: 0, pulled: 0 };
      }

      if (pullRes.serverResetGeneration === undefined) {
          console.warn('Authoritative server generation unavailable, halting sync');
          syncEventEmitter.emit({ type: 'sync_finished', pushed: 0, pulled: 0, timestamp: new Date().toISOString() });
          this.isSyncing = false;
          return { pushed: 0, pulled: 0 };
      }

      const serverGen = pullRes.serverResetGeneration;
      const localGen = syncState.resetGeneration !== undefined ? syncState.resetGeneration : -1;
      const wasReconciling = syncState.status === 'RECONCILIATION_REQUIRED' || syncState.reconciliationRequired;
      let pullCursor = syncState.lastAppliedChangeSequence || 0;

      if (serverGen > localGen || wasReconciling) {
        syncState.resetGeneration = serverGen;
        if (serverGen > localGen) {
          syncState.lastAppliedChangeSequence = 0;
          // REPAIR D: Full operational reconciliation on generation change
          // Reset the remote read model, but never erase commands/entities that
          // were created locally and are still waiting for authoritative sync.
          await localDb.clearOperationalData({ preservePendingMutations: true });
          // The domain read-model maps are separate from localDb's cache. Clear them
          // before replay so equal-version canonical rows are not incorrectly skipped.
          this.onAuthoritativeReset?.();
        }
        syncState.reconciliationRequired = false;
        syncState.status = 'READY';
        await localDb.setSyncState(syncState);

        // Atomic Promotion of PENDING_RECONCILIATION commands and Quarantine of stale generation commands
        const allOutbox = (await localDb.listOutbox()).filter(item => Boolean(activeAdminId) && item.actorAdminId === activeAdminId);

        // 1. Quarantine any stale generation commands
        const staleCommands = allOutbox.filter(
          item =>
            item.resetGeneration !== undefined &&
            item.resetGeneration >= 0 &&
            item.resetGeneration < serverGen &&
            (item.status === 'pending' ||
              item.status === 'syncing' ||
              item.status === 'blocked' ||
              item.status === 'conflict')
        );

        if (staleCommands.length > 0) {
          await localDb.runTransaction(['outbox', 'syncHistory'], 'readwrite', (tx) => {
            for (const item of staleCommands) {
              item.status = 'rejected';
              item.lastError = 'RESET_GENERATION_MISMATCH';
              localDb.saveOutboxWithTx(tx, item);

              let hist = localDb.getHistorySync(item.commandId);
              if (!hist) {
                hist = {
                  historyId: item.commandId,
                  commandId: item.commandId,
                  groupId: item.groupId,
                  commandType: item.commandType,
                  entityType: item.aggregateType || 'UNKNOWN',
                  entityId: item.aggregateId || item.commandId,
                  state: 'FAILED_PERMANENT',
                  createdAt: item.createdAt || new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  attemptCount: (item.retryCount || 0) + 1,
                  lastAttemptAt: new Date().toISOString(),
                  errorMessage: 'RESET_GENERATION_MISMATCH',
                  retryEligible: false,
                };
              } else {
                hist.state = 'FAILED_PERMANENT';
                hist.errorMessage = 'RESET_GENERATION_MISMATCH';
                hist.retryEligible = false;
                hist.updatedAt = new Date().toISOString();
              }
              localDb.saveHistoryWithTx(tx, hist);
            }
          });
        }

        const pendingPromotions = allOutbox.filter(item => item.status === 'PENDING_RECONCILIATION');
        
        if (pendingPromotions.length > 0) {
            const promotionsToApply: OutboxRecord[] = [];
            
            for (const item of pendingPromotions) {
                let isValid = true;
                const aggregate = await localDb.get(item.aggregateType, item.aggregateId);
                
                if (item.expectedVersion !== undefined && aggregate && (aggregate as any).version !== item.expectedVersion) {
                    isValid = false;
                    item.status = 'conflict';
                    item.lastError = 'Version conflict';
                    const historyUpdatedAt = new Date().toISOString();
                    let hist = await localDb.getHistoryByCommandId(item.commandId);
                    if (!hist) {
                        hist = {
                            historyId: item.commandId,
                            commandId: item.commandId,
                            groupId: item.groupId,
                            commandType: item.commandType,
                            entityType: item.aggregateType || 'UNKNOWN',
                            entityId: item.aggregateId || item.commandId,
                            state: 'CONFLICT',
                            errorClass: 'CONFLICT',
                            errorMessage: 'Version conflict',
                            retryEligible: false,
                            createdAt: item.createdAt || historyUpdatedAt,
                            updatedAt: historyUpdatedAt,
                            attemptCount: Number(item.retryCount) || 0,
                        };
                    } else {
                        hist.state = 'CONFLICT';
                        hist.errorClass = 'CONFLICT';
                        hist.errorMessage = 'Version conflict';
                        hist.retryEligible = false;
                        hist.updatedAt = historyUpdatedAt;
                    }
                    await this.persistCommandState(item, hist);
                }

                if (isValid) {
                    promotionsToApply.push(item);
                }
            }
            
            if (promotionsToApply.length > 0) {
                await localDb.runTransaction(['outbox', 'syncHistory'], 'readwrite', (tx) => {
                    for (const item of promotionsToApply) {
                        item.status = 'pending';
                        item.lastError = undefined;
                        item.nextRetryAt = undefined;
                        item.resetGeneration = serverGen;
                        item.payload = { ...(item.payload as any), resetGeneration: serverGen };
                        const historyUpdatedAt = new Date().toISOString();
                        let hist = localDb.getHistorySync(item.commandId);
                        if (!hist) {
                            hist = {
                                historyId: item.commandId,
                                commandId: item.commandId,
                                groupId: item.groupId,
                                commandType: item.commandType,
                                entityType: item.aggregateType || 'UNKNOWN',
                                entityId: item.aggregateId || item.commandId,
                                state: 'READY',
                                createdAt: item.createdAt || historyUpdatedAt,
                                updatedAt: historyUpdatedAt,
                                attemptCount: Number(item.retryCount) || 0,
                                dependencyCommandId: item.dependencyCommandId,
                                dependencyCommandIds: item.dependencyCommandIds,
                                dependencies: item.dependencies,
                                priority: item.priority,
                            };
                        } else {
                            hist.state = 'READY';
                            hist.errorClass = undefined;
                            hist.errorMessage = undefined;
                            hist.errorDetails = undefined;
                            hist.errorHint = undefined;
                            hist.failureStage = undefined;
                            hist.retryEligible = undefined;
                            hist.nextRetryAt = undefined;
                            hist.updatedAt = historyUpdatedAt;
                        }
                        localDb.saveHistoryWithTx(tx, hist);
                        localDb.saveOutboxWithTx(tx, item);
                    }
                });
            }
        }
      }

      // A generation change invalidates the previously pulled cursor window.
      // Re-pull from sequence 0 after local reconciliation so the rebuilt
      // operational read model receives the complete authoritative snapshot.
      if (serverGen > localGen || wasReconciling) {
        // Reconciliation deliberately replays the canonical log from its start.
        pullCursor = 0;
        const rebuiltPull = await pullForActiveAccount(0);
        if (rebuiltPull.serverResetGeneration === undefined || rebuiltPull.serverResetGeneration !== serverGen) {
          throw new Error('Authoritative reset generation changed during reconciliation; retry sync');
        }
        pullRes = rebuiltPull;
      }

      // Drain every scanned server page before pushing outbox commands. The server
      // may omit purchase changes owned by other admins while still advancing
      // latestSequence over those invisible rows. Checkpoint that scan cursor,
      // not merely the last visible row, or a trailing hidden page can starve
      // every later change indefinitely.
      while (true) {
        const sortedChanges = [...pullRes.changes].sort((a, b) => a.sequenceId - b.sequenceId);
        const reportedPageCursor = pullRes.latestSequence;
        const pageCursor = reportedPageCursor === undefined || reportedPageCursor === null
          ? (sortedChanges.length > 0 ? sortedChanges[sortedChanges.length - 1].sequenceId : pullCursor)
          : Number(reportedPageCursor);
        if (!Number.isSafeInteger(pageCursor) || pageCursor < pullCursor) {
          throw new Error('CHANGE_LOG_PULL_INVALID_LATEST_SEQUENCE: invalid server scan cursor');
        }
        if (sortedChanges.some((change, index) =>
          !Number.isSafeInteger(change.sequenceId) ||
          change.sequenceId <= pullCursor ||
          change.sequenceId > pageCursor ||
          (index > 0 && change.sequenceId <= sortedChanges[index - 1].sequenceId)
        )) {
          throw new Error('CHANGE_LOG_PULL_INVALID_SEQUENCE: returned page is not strictly ordered within cursor');
        }
        if (pageCursor === pullCursor) {
          if (sortedChanges.length > 0) {
            throw new Error('CHANGE_LOG_PULL_INVALID_SEQUENCE: changes returned without cursor progress');
          }
          break;
        }

        const pulledAt = new Date().toISOString();
        const updatedState = {
          ...syncState,
          lastAppliedChangeSequence: pageCursor,
          lastPulledAt: pulledAt,
        };
        if (sortedChanges.length > 0) {
          await localDb.runTransaction(['kvStore', 'syncState'], 'readwrite', (tx) => {
            for (const change of sortedChanges) {
              try {
                if (this.onDeltaApplied) {
                  this.onDeltaApplied(change, tx);
                } else if (change.action === 'DELETE' || change.action === 'TOMBSTONE') {
                  localDb.removeWithTx(tx, change.entityType, change.entityId);
                } else {
                  localDb.setWithTx(tx, change.entityType, change.entityId, change.payload);
                }
              } catch (deltaErr) {
                console.error(`Failed to apply delta change sequence ${change.sequenceId}:`, deltaErr);
                throw deltaErr;
              }
            }
            localDb.setSyncStateWithTx(tx, updatedState);
          });
        } else {
          // This page contained only rows filtered for other admins. Advancing
          // the cursor is still safe because latestSequence covers every row
          // scanned by the server page.
          await localDb.runTransaction(['syncState'], 'readwrite', (tx) => {
            localDb.setSyncStateWithTx(tx, updatedState);
          });
        }

        // Count only committed visible changes; filtered rows still advance the
        // durable scan cursor but are not reported as applied business changes.
        pulledCount += sortedChanges.length;
        pullCursor = pageCursor;
        syncState.lastAppliedChangeSequence = pageCursor;
        syncState.lastPulledAt = pulledAt;

        pullRes = await pullForActiveAccount(pullCursor, 500);
        if (pullRes.serverResetGeneration === undefined || pullRes.serverResetGeneration !== serverGen) {
          throw new Error('Authoritative reset generation changed during incremental pull; retry sync');
        }
      }

      // Normalize interrupted commands once at the start of this sync cycle.
      // Running this inside the scheduler loop would immediately re-queue a
      // command that just failed and erase its failure evidence before the UI
      // or repair flow can inspect it.
      this.markDiagnosticStage('outbox.resume_interrupted_commands');
      await this.resumePendingOutbox(activeAdminId, commandIds);

      // 1. Dependency-aware execution of Outbox commands
      const scheduler = new OutboxScheduler();
      const previouslyBlocked = new Set<ID>();
      const processedInCycle = new Set<ID>();

      while (true) {
        this.markDiagnosticStage('outbox.read_sync_state');
        const currentSyncState = await localDb.getSyncState('global');
        const activeServerGen = currentSyncState?.resetGeneration !== undefined ? currentSyncState.resetGeneration : -1;

        this.markDiagnosticStage('outbox.read_queue');
        const rawOutboxItems = (await localDb.listOutbox()).filter(item => Boolean(activeAdminId) && item.actorAdminId === activeAdminId);
        for (const item of rawOutboxItems) {
          if (commandIds && !commandIds.has(item.commandId)) continue;
          if (
            item.status === 'pending' ||
            item.status === 'syncing' ||
            item.status === 'blocked' ||
            item.status === 'conflict'
          ) {
            // Check A: Stale Reset Generation Quarantine
            if (
              activeServerGen >= 0 &&
              item.resetGeneration !== undefined &&
              item.resetGeneration >= 0 &&
              item.resetGeneration !== activeServerGen
            ) {
              item.status = 'rejected';
              item.lastError = 'RESET_GENERATION_MISMATCH';

              const historyUpdatedAt = new Date().toISOString();
              let hist = await localDb.getHistoryByCommandId(item.commandId);
              if (!hist) {
                hist = {
                  historyId: item.commandId,
                  commandId: item.commandId,
                  groupId: item.groupId,
                  commandType: item.commandType,
                  entityType: item.aggregateType || 'UNKNOWN',
                  entityId: item.aggregateId || item.commandId,
                  state: 'FAILED_PERMANENT',
                  createdAt: item.createdAt || historyUpdatedAt,
                  updatedAt: historyUpdatedAt,
                  attemptCount: (item.retryCount || 0) + 1,
                  lastAttemptAt: historyUpdatedAt,
                  errorMessage: 'RESET_GENERATION_MISMATCH',
                  retryEligible: false,
                };
              } else {
                hist.state = 'FAILED_PERMANENT';
                hist.errorMessage = 'RESET_GENERATION_MISMATCH';
                hist.retryEligible = false;
                hist.updatedAt = historyUpdatedAt;
              }
              await this.persistCommandState(item, hist);
              continue;
            }

            // Check B: Non-UUID Identity Payload Quarantine
            if (containsNonUuidIdentity(item.payload)) {
              item.status = 'rejected';
              item.lastError = 'INVALID_UUID_IDENTIFIER';
              const historyUpdatedAt = new Date().toISOString();
              let hist = await localDb.getHistoryByCommandId(item.commandId);
              if (!hist) {
                hist = {
                  historyId: item.commandId,
                  commandId: item.commandId,
                  groupId: item.groupId,
                  commandType: item.commandType,
                  entityType: item.aggregateType || 'UNKNOWN',
                  entityId: item.aggregateId || item.commandId,
                  state: 'FAILED_PERMANENT',
                  createdAt: item.createdAt || historyUpdatedAt,
                  updatedAt: historyUpdatedAt,
                  attemptCount: (item.retryCount || 0) + 1,
                  lastAttemptAt: historyUpdatedAt,
                  errorMessage: 'INVALID_UUID_IDENTIFIER',
                  retryEligible: false,
                };
              } else {
                hist.state = 'FAILED_PERMANENT';
                hist.errorMessage = 'INVALID_UUID_IDENTIFIER';
                hist.retryEligible = false;
                hist.updatedAt = historyUpdatedAt;
              }
              await this.persistCommandState(item, hist);
              continue;
            }
          }
        }

        this.markDiagnosticStage('outbox.read_queue_for_scheduler');
        // Reuse the just-read queue snapshot. Quarantine writes above mutate these
        // same in-memory records, so a second full Outbox read adds no new state.
        const outboxItems = rawOutboxItems;
        const paymentHistoryByCommandId = new Map<string, SyncHistoryRecord | null>();
        const paymentHistoryItems = outboxItems.filter(item => isPaymentOutboxCommandType(item.commandType));
        this.markDiagnosticStage('outbox.payment_history_lookup', null, `count=${paymentHistoryItems.length}`);
        let paymentHistoryCompleted = 0;
        await Promise.all(paymentHistoryItems.map(async item => {
          const history = await localDb.getHistoryByCommandId(item.commandId);
          paymentHistoryByCommandId.set(item.commandId, history);
          paymentHistoryCompleted += 1;
          this.updateDiagnosticProgress(
            'outbox.payment_history_lookup',
            item.commandId,
            `completed=${paymentHistoryCompleted}/${paymentHistoryItems.length}`
          );
        }));
        this.updateDiagnosticProgress('outbox.payment_history_lookup.complete', null, `count=${paymentHistoryItems.length}`);

        // Any financial/security command requiring a fresh BIN must remain
        // outside the transport queue until it has been explicitly authorized.
        // This includes legacy CREATE_PAYMENT and POST_PAYMENT rows without the deferred marker.
        this.markDiagnosticStage('outbox.bin_authorization_scan', null, `count=${outboxItems.length}`);
        for (let outboxIndex = 0; outboxIndex < outboxItems.length; outboxIndex++) {
          const item = outboxItems[outboxIndex];
          this.updateDiagnosticProgress(
            'outbox.bin_authorization_scan',
            item.commandId,
            `item=${outboxIndex + 1}/${outboxItems.length} | type=${item.commandType} | status=${item.status}`
          );
          if (commandIds && !commandIds.has(item.commandId)) continue;
          const binRequired = isBinRequiredOutboxCommand(item);
          if (import.meta.env.MODE === 'test' && item.commandType === 'DELIVER_ORDER_ITEM') {
            console.info('[SYNC_BIN_DIAGNOSTIC]', {
              commandId: item.commandId,
              itemActor: item.actorAdminId,
              activeActor: activeAdminId,
              credentialAvailable: Boolean(getTransientBinCredential(item.commandId, item.actorAdminId)),
              binRequired,
              status: item.status,
            });
          }
          if (item.status === 'accepted' || !binRequired) continue;
          if (isPaymentOutboxCommandType(item.commandType) && isPaymentProofRequiredOutboxCommand(item, paymentHistoryByCommandId.get(item.commandId)?.attemptCount)) continue;
          if (item.status === 'blocked' && item.lastError === 'BIN_REQUIRED') continue;
          const paymentAbsenceVerified = isPaymentOutboxCommandType(item.commandType) &&
            /^PAYMENT_ABSENCE_VERIFIED:/i.test(String(item.lastError || ''));
          const authorizationReason = paymentAbsenceVerified ? String(item.lastError) : 'BIN_REQUIRED';
          item.status = 'blocked';
          item.lastError = authorizationReason;
          const historyUpdatedAt = new Date().toISOString();
          let hist = await localDb.getHistoryByCommandId(item.commandId);
          if (!hist) {
            hist = {
              historyId: item.commandId,
              commandId: item.commandId,
              groupId: item.groupId,
              commandType: item.commandType,
              entityType: item.aggregateType || 'UNKNOWN',
              entityId: item.aggregateId || item.commandId,
              state: 'BLOCKED',
              errorClass: 'AUTHORIZATION',
              errorMessage: authorizationReason,
              retryEligible: false,
              createdAt: item.createdAt || historyUpdatedAt,
              updatedAt: historyUpdatedAt,
              attemptCount: Number(item.retryCount) || 0,
            };
          } else {
            hist.state = 'BLOCKED';
            hist.errorClass = 'AUTHORIZATION';
            hist.errorMessage = authorizationReason;
            hist.retryEligible = false;
            hist.updatedAt = historyUpdatedAt;
          }
          await this.persistCommandState(item, hist);
          syncEventEmitter.emit({
            type: 'command_status_changed',
            commandId: item.commandId,
            groupId: item.groupId,
            newState: 'BLOCKED',
            error: 'BIN_REQUIRED',
            timestamp: new Date().toISOString(),
          });
        }

        this.markDiagnosticStage('outbox.filter_candidates', null, `total=${outboxItems.length}`);
        const candidates = outboxItems.filter(
          i =>
            Boolean(activeAdminId) && i.actorAdminId === activeAdminId &&
            (!commandIds || commandIds.has(i.commandId)) &&
            !processedInCycle.has(i.commandId) &&
            !isBinRequiredOutboxCommand(i) &&
            !isPaymentProofRequiredOutboxCommand(i, paymentHistoryByCommandId.get(i.commandId)?.attemptCount) &&
            (i.status === 'pending' ||
              (i.status === 'blocked' && !isMissingBusinessDayError(i.lastError)) ||
              i.status === 'syncing' ||
              (i.status === 'conflict' && (isRetryableOutboxError(i.lastError) || hasVerifiedPaymentRetryAuthorization(i))) ||
              (i.status === 'rejected' && (isRetryableOutboxError(i.lastError) || hasVerifiedPaymentRetryAuthorization(i))))
        );

        this.updateDiagnosticProgress(
          'outbox.filter_candidates.complete',
          null,
          `readyCandidates=${candidates.length} | total=${outboxItems.length}`
        );
        if (candidates.length === 0) {
          break;
        }

        this.markDiagnosticStage('outbox.schedule_dependencies', null, `candidates=${candidates.length}`);
        const scheduleResult = await scheduler.schedule(
          candidates,
          outboxItems,
          (id) => localDb.getHistoryByCommandId(id),
          (event) => this.updateDiagnosticProgress(
            `outbox.schedule_dependencies.${event.stage}`,
            event.commandId || null,
            [
              event.dependencyId ? `dependency=${event.dependencyId}` : null,
              event.candidateIndex !== undefined ? `candidate=${event.candidateIndex}/${event.candidateCount ?? '?'}` : null,
              event.dependencyIndex !== undefined ? `dependencyIndex=${event.dependencyIndex}/${event.dependencyCount ?? '?'}` : null,
            ].filter(Boolean).join(' | ') || null
          )
        );

        // A. Handle cyclic commands
        if (scheduleResult.cyclic.size > 0) {
          for (const cyclicId of scheduleResult.cyclic) {
            const item = outboxItems.find(o => o.commandId === cyclicId);
            if (item && item.status !== 'blocked') {
              item.status = 'blocked';
              item.lastError = 'Circular dependency detected';
              const historyUpdatedAt = new Date().toISOString();
              let hist = await localDb.getHistoryByCommandId(cyclicId);
              if (!hist) {
                hist = {
                  historyId: cyclicId,
                  commandId: cyclicId,
                  groupId: item.groupId,
                  commandType: item.commandType,
                  entityType: item.aggregateType || 'UNKNOWN',
                  entityId: item.aggregateId || cyclicId,
                  state: 'BLOCKED',
                  errorClass: 'CONFLICT',
                  errorMessage: 'Circular dependency detected',
                  retryEligible: false,
                  createdAt: item.createdAt || historyUpdatedAt,
                  updatedAt: historyUpdatedAt,
                  attemptCount: Number(item.retryCount) || 0,
                  dependencyCommandId: item.dependencyCommandId,
                  dependencyCommandIds: item.dependencyCommandIds,
                  dependencies: item.dependencies,
                  priority: item.priority,
                };
              } else {
                hist.state = 'BLOCKED';
                hist.errorClass = 'CONFLICT';
                hist.errorMessage = 'Circular dependency detected';
                hist.retryEligible = false;
                hist.updatedAt = historyUpdatedAt;
              }
              await this.persistCommandState(item, hist);
              syncEventEmitter.emit({
                type: 'command_blocked',
                commandId: cyclicId,
                dependencies: Array.from(scheduleResult.cyclic),
                reason: 'Circular dependency detected',
                timestamp: new Date().toISOString(),
              });
              syncEventEmitter.emit({
                type: 'command_status_changed',
                commandId: cyclicId,
                newState: 'BLOCKED',
                error: 'Circular dependency detected',
                timestamp: new Date().toISOString(),
              });
            }
          }
        }

        // B. Handle blocked commands.
        // Build the pending day-creator lookup once per scheduler pass instead of
        // rescanning the complete outbox for every blocked CREATE_ORDER.
        const pendingDayCreatorIds = new Set<string>();
        for (const candidate of outboxItems) {
          if (candidate.commandType !== 'OPEN_DAY' ||
              !['pending', 'syncing', 'blocked', 'conflict'].includes(candidate.status)) continue;
          const candidatePayload = (candidate.payload || {}) as any;
          for (const id of [candidate.commandId, candidate.aggregateId, candidatePayload.id, candidatePayload.businessDayId]) {
            if (typeof id === 'string' && id) pendingDayCreatorIds.add(id);
          }
        }
        const localBusinessDayCache = new Map<string, boolean>();
        for (const [blockedId, info] of scheduleResult.blocked) {
          if (scheduleResult.cyclic.has(blockedId)) continue;
          const item = info.record;
          const itemPayload = (item.payload || {}) as any;
          const referencedDayId = String(itemPayload.dayId || itemPayload.day_id || '');
          let localBusinessDayExists = true;
          if (item.commandType === 'CREATE_ORDER' && referencedDayId &&
              info.unsatisfiedDependencies.includes(referencedDayId) &&
              !pendingDayCreatorIds.has(referencedDayId)) {
            if (!localBusinessDayCache.has(referencedDayId)) {
              localBusinessDayCache.set(
                referencedDayId,
                Boolean(await localDb.get('businessDays', referencedDayId))
              );
            }
            localBusinessDayExists = localBusinessDayCache.get(referencedDayId)!;
          }
          const missingLocalBusinessDay = item.commandType === 'CREATE_ORDER' &&
            Boolean(referencedDayId) &&
            info.unsatisfiedDependencies.includes(referencedDayId) &&
            !pendingDayCreatorIds.has(referencedDayId) &&
            !localBusinessDayExists;
          const nextBlockedError = missingLocalBusinessDay
            ? 'MISSING_BUSINESS_DAY: The order references a business day that is absent from the local authoritative cache.'
            : info.reason;

          // Most blocked records remain blocked across successive passes. Do not
          // read their history or open IndexedDB write transactions when neither
          // the state nor the diagnostic reason changed.
          if (item.status === 'blocked' && item.lastError === nextBlockedError) {
            continue;
          }
          item.status = 'blocked';
          item.lastError = nextBlockedError;
          const historyUpdatedAt = new Date().toISOString();
          let hist = await localDb.getHistoryByCommandId(blockedId);
          if (!hist) {
            hist = {
              historyId: blockedId,
              commandId: blockedId,
              groupId: item.groupId,
              commandType: item.commandType,
              entityType: item.aggregateType || 'UNKNOWN',
              entityId: item.aggregateId || blockedId,
              state: 'BLOCKED',
              errorClass: missingLocalBusinessDay ? 'MISSING_BUSINESS_DAY' : undefined,
              errorMessage: item.lastError || info.reason,
              retryEligible: missingLocalBusinessDay ? false : undefined,
              createdAt: item.createdAt || historyUpdatedAt,
              updatedAt: historyUpdatedAt,
              attemptCount: Number(item.retryCount) || 0,
              dependencyCommandId: item.dependencyCommandId,
              dependencyCommandIds: item.dependencyCommandIds,
              dependencies: item.dependencies,
              priority: item.priority,
            };
          } else {
            const previousHistoryState = hist.state;
            hist.state = 'BLOCKED';
            if (missingLocalBusinessDay) {
              hist.errorClass = 'MISSING_BUSINESS_DAY';
              hist.errorMessage = item.lastError;
              hist.retryEligible = false;
            } else if (previousHistoryState !== 'WAITING_DEPENDENCY') {
              hist.errorMessage = info.reason;
            }
            hist.updatedAt = historyUpdatedAt;
          }
          await this.persistCommandState(item, hist);
          if (!previouslyBlocked.has(blockedId)) {
            previouslyBlocked.add(blockedId);
            syncEventEmitter.emit({
              type: 'command_blocked',
              commandId: blockedId,
              dependencies: info.unsatisfiedDependencies,
              reason: info.reason,
              timestamp: new Date().toISOString(),
            });
            syncEventEmitter.emit({
              type: 'command_status_changed',
              commandId: blockedId,
              groupId: item.groupId,
              newState: 'BLOCKED',
              error: info.reason,
              timestamp: new Date().toISOString(),
            });
          }
        }

        // C. If no ready commands remain, break
        if (scheduleResult.ready.length === 0) {
          break;
        }

        // D. Process every command that is already dependency-ready, in priority/FIFO
        // order. Dependencies that are not yet accepted are absent from this batch
        // and will be reconsidered on the next scheduler pass.
        for (const item of scheduleResult.ready) {
          if (processedInCycle.has(item.commandId)) continue;

        if (previouslyBlocked.has(item.commandId) || item.status === 'blocked') {
          item.status = 'pending';
          item.lastError = undefined;
          const historyUpdatedAt = new Date().toISOString();
          let hist = await localDb.getHistoryByCommandId(item.commandId);
          if (!hist) {
            hist = {
              historyId: item.commandId,
              commandId: item.commandId,
              groupId: item.groupId,
              commandType: item.commandType,
              entityType: item.aggregateType || 'UNKNOWN',
              entityId: item.aggregateId || item.commandId,
              state: 'READY',
              createdAt: item.createdAt || historyUpdatedAt,
              updatedAt: historyUpdatedAt,
              attemptCount: Number(item.retryCount) || 0,
              dependencyCommandId: item.dependencyCommandId,
              dependencyCommandIds: item.dependencyCommandIds,
              dependencies: item.dependencies,
              priority: item.priority,
            };
          } else {
            hist.state = 'READY';
            hist.errorClass = undefined;
            hist.errorMessage = undefined;
            hist.errorDetails = undefined;
            hist.errorHint = undefined;
            hist.failureStage = undefined;
            hist.retryEligible = undefined;
            hist.updatedAt = historyUpdatedAt;
          }
          await this.persistCommandState(item, hist);
          previouslyBlocked.delete(item.commandId);
          syncEventEmitter.emit({
            type: 'command_unblocked',
            commandId: item.commandId,
            timestamp: new Date().toISOString(),
          });
          syncEventEmitter.emit({
            type: 'command_status_changed',
            commandId: item.commandId,
            groupId: item.groupId,
            newState: 'READY',
            timestamp: new Date().toISOString(),
          });
        }

        // E. Dispatch command execution. The account is checked again immediately
        // before the command leaves the device; commands from another saved account
        // must never be replayed under the currently active Supabase session.
        if (!activeAdminId || item.actorAdminId !== activeAdminId || getActiveAdminIdForSync() !== activeAdminId) {
          throw new Error('ACTIVE_ACCOUNT_CHANGED_DURING_SYNC');
        }
        processedInCycle.add(item.commandId);

        this.markDiagnosticStage('command.read_history', item.commandId);
        let history = await localDb.getHistoryByCommandId(item.commandId);
        const now = new Date().toISOString();
        const currentAttempts = history?.attemptCount !== undefined ? history.attemptCount : (item.retryCount || 0);
        const attemptCount = currentAttempts + 1;

        if (!history) {
          history = {
            historyId: item.commandId,
            commandId: item.commandId,
            groupId: item.groupId,
            commandType: item.commandType,
            entityType: item.aggregateType || 'UNKNOWN',
            entityId: item.aggregateId || item.commandId,
            state: 'ATTEMPTING',
            createdAt: item.createdAt || now,
            updatedAt: now,
            attemptCount,
            lastAttemptAt: now,
            dependencyCommandId: item.dependencyCommandId,
            dependencyCommandIds: item.dependencyCommandIds,
            dependencies: item.dependencies,
            priority: item.priority,
          };
        } else {
          history.state = 'ATTEMPTING';
          history.attemptCount = attemptCount;
          history.lastAttemptAt = now;
          history.updatedAt = now;
        }

        item.status = 'syncing';
        // Never persist a BIN, even while an RPC is in flight. Keep only a
        // non-secret marker so an interrupted attempt asks for fresh authorization.
        this.markDiagnosticStage('command.persist_attempting', item.commandId);
        await this.persistCommandState({
          ...item,
          payload: redactBinCredentialFromPayload(item.payload),
        }, history);

        syncEventEmitter.emit({
          type: 'command_attempt_started',
          commandId: item.commandId,
          attemptCount: history.attemptCount,
          groupId: item.groupId,
          timestamp: now,
        });
        syncEventEmitter.emit({
          type: 'command_status_changed',
          commandId: item.commandId,
          groupId: item.groupId,
          newState: 'SYNCING',
          timestamp: now,
        });

        let rpcReachedForCommand = false;
        let serverAcceptedForCommand = false;
        try {
          syncEventEmitter.emit({
            type: 'rpc_started',
            commandId: item.commandId,
            groupId: item.groupId,
            timestamp: new Date().toISOString(),
          });
          const transientBin = getTransientBinCredential(item.commandId, item.actorAdminId);
          const safeSemanticPayload = redactAuthorizationSecretsFromPayload(item.payload);
          const outgoingPayload = transientBin
            ? { ...safeSemanticPayload, bin: transientBin, deferBinVerification: false }
            : safeSemanticPayload;
          // Re-read the active account after all local awaits and immediately before
          // the RPC starts. If the user switched accounts mid-cycle, keep the same
          // command pending; never send it with another account's bearer token.
          if (!activeAdminId || item.actorAdminId !== activeAdminId) {
            throw new Error('ACTIVE_ACCOUNT_CHANGED_DURING_SYNC');
          }
          // Revalidate the authoritative Supabase session immediately before
          // each command dispatch; the server independently enforces the actor ID.
          this.markDiagnosticStage('command.verify_account_before_rpc', item.commandId);
          await assertSyncAccount();
          this.markDiagnosticStage('command.rpc_in_flight', item.commandId);
          const res = await this.transport.pushCommand({
            commandId: item.commandId,
            commandType: item.commandType,
            payload: outgoingPayload,
            expectedVersion: item.expectedVersion,
            deviceId: item.deviceId,
            actorAdminId: item.actorAdminId,
            resetGeneration: item.resetGeneration !== undefined ? item.resetGeneration : -1,
          });

          const rpcReached = res.rpcReached !== undefined ? res.rpcReached : true;
          rpcReachedForCommand = rpcReached;
          serverAcceptedForCommand = Boolean(res.success && rpcReached);
          history.rpcReached = rpcReached;
          history.updatedAt = new Date().toISOString();

          // The account can switch while the network request is in flight.
          // Never apply an accepted response into the newly active account.
          await assertSyncAccount();

          syncEventEmitter.emit({
            type: 'rpc_finished',
            commandId: item.commandId,
            groupId: item.groupId,
            success: res.success,
            rpcReached: rpcReached ? 'YES' : 'NO',
            timestamp: new Date().toISOString(),
          });

          if (res.success) {
            // A successful RPC may canonicalize an entity ID (for example, OPEN_DAY
            // can resolve an existing row by business_date). Reconcile dependent
            // local references before the next scheduler pass can send them.
            if (this.onCommandAccepted) await this.onCommandAccepted(item, res);
            await assertSyncAccount();
            item.status = 'accepted';
            item.lastError = undefined;
            item.serverProcessedAt = new Date().toISOString();

            // Keep optimistic overlays visible until the final authoritative pull
            // has committed. Removing them here creates a gap: the command is accepted,
            // but its canonical delta has not yet hydrated the base read model.
            // The accepted outbox record is cleaned up after that pull succeeds.
            item.payload = redactAuthorizationSecretsFromPayload(item.payload);

            history.state = 'SUCCESS';
            history.completedAt = new Date().toISOString();
            history.errorClass = undefined;
            history.errorMessage = undefined;
            history.errorDetails = undefined;
            history.errorHint = undefined;
            history.failureStage = undefined;
            history.retryEligible = undefined;
            history.updatedAt = new Date().toISOString();
            this.markDiagnosticStage('command.persist_success', item.commandId);
          await this.persistCommandState(item, history);
            pushedCount++;

            syncEventEmitter.emit({
              type: 'command_status_changed',
              commandId: item.commandId,
              groupId: item.groupId,
              newState: 'SUCCEEDED',
              timestamp: new Date().toISOString(),
            });
          } else {
            if (res.code === 'ACTIVE_ACCOUNT_CHANGED_DURING_SYNC') {
              throw new Error('ACTIVE_ACCOUNT_CHANGED_DURING_SYNC');
            }
            const classification = classifySyncError(res);
            history.state = classification.errorClass === 'CONFLICT' ? 'CONFLICT' : 'FAILED';
            history.failureStage = classification.failureStage;
            history.errorClass = classification.errorClass;
            history.errorMessage = res.error;
            history.errorDetails = classification.errorDetails || res.errorDetails;
            history.errorHint = classification.errorHint || res.errorHint;
            history.httpStatus = classification.httpStatus || res.httpStatus;
            history.postgresSqlstate = classification.postgresSqlstate || res.postgresSqlstate;
            history.constraintName = classification.constraintName || res.constraintName;
            history.retryEligible = classification.retryEligible;

            if (res.code === 'MISSING_BUSINESS_DAY' || classification.errorClass === 'MISSING_BUSINESS_DAY') {
              // A deleted/missing business-day parent is a recoverable data-link conflict,
              // not a failed order. Keep the outbox payload and optimistic overlay intact
              // until an administrator explicitly reattaches or recreates the day.
              item.status = 'blocked';
              item.lastError = `MISSING_BUSINESS_DAY: ${res.error || 'Referenced business day no longer exists'}`;
              history.state = 'BLOCKED';
              history.errorClass = 'MISSING_BUSINESS_DAY';
              history.errorMessage = item.lastError;
              history.retryEligible = false;
              history.updatedAt = new Date().toISOString();
            } else if (res.code === 'IDEMPOTENCY_CONFLICT') {
              item.status = 'rejected';
            } else if (classification.errorClass === 'CONFLICT') {
              // A true version/idempotency conflict may already reflect a remote
              // mutation; keep it for explicit administrator reconciliation.
              item.status = 'conflict';
            } else {
              // Retryable NETWORK/SERVER/RPC errors and permanent validation/authz
              // failures are rejected, then policy decides whether they may replay.
              item.status = 'rejected';
            }
            item.retryCount = history.attemptCount;
            const missingBusinessDay = res.code === 'MISSING_BUSINESS_DAY' ||
              classification.errorClass === 'MISSING_BUSINESS_DAY' ||
              isMissingBusinessDayError(res.error);
            item.lastError = missingBusinessDay
              ? `MISSING_BUSINESS_DAY: ${res.error || 'Referenced business day no longer exists'}`
              : `${classification.errorClass}: ${res.error || 'Remote command failed'}`;
            item.payload = redactBinCredentialFromPayload(item.payload);
            if (missingBusinessDay) {
              item.status = 'blocked';
              history.errorClass = 'MISSING_BUSINESS_DAY';
              history.failureStage = 'REMOTE_EXECUTION';
              history.retryEligible = false;
              history.errorMessage = res.error || 'Referenced business day no longer exists';
            }

            const shouldRollback = !isRetryableOutboxError(item.lastError) && !missingBusinessDay;
            history.state = missingBusinessDay
              ? 'BLOCKED'
              : item.status === 'conflict' || classification.errorClass === 'CONFLICT' || res.code === 'IDEMPOTENCY_CONFLICT'
                ? 'CONFLICT'
                : 'FAILED';
            history.updatedAt = new Date().toISOString();
            this.markDiagnosticStage('command.persist_failure', item.commandId);
            await this.persistCommandState(
              item,
              history,
              shouldRollback ? ['kvStore', 'mutationSnapshots', 'optimisticOverlays'] : [],
              shouldRollback
                ? (tx) => {
                    localDb.rollbackMutationSnapshotWithTx(tx, item.commandId);
                    localDb.removeOverlaysForCommandWithTx(tx, item.commandId);
                  }
                : undefined
            );
            if (missingBusinessDay) {
              syncEventEmitter.emit({
                type: 'command_blocked',
                commandId: item.commandId,
                dependencies: [],
                reason: item.lastError || 'MISSING_BUSINESS_DAY',
                timestamp: new Date().toISOString(),
              });
            } else {
              syncEventEmitter.emit({
                type: 'command_failed',
                commandId: item.commandId,
                groupId: item.groupId,
                error: res.error || 'Unknown error',
                timestamp: new Date().toISOString(),
              });
            }
            syncEventEmitter.emit({
              type: 'command_status_changed',
              commandId: item.commandId,
              groupId: item.groupId,
              newState: missingBusinessDay ? 'BLOCKED' : history.state === 'CONFLICT' ? 'CONFLICT' : 'FAILED',
              error: res.error,
              timestamp: new Date().toISOString(),
            });
          }
        } catch (err: any) {
          const errMsg = err?.message || 'Network error';
          if (errMsg === 'ACTIVE_ACCOUNT_CHANGED_DURING_SYNC' && rpcReachedForCommand && serverAcceptedForCommand) {
            // The server committed this exact command, but the account changed
            // before local reconciliation. Preserve its idempotency key and let
            // only its owning account replay that same key to receive the cached
            // canonical result; never execute it under the newly active account.
            history.rpcReached = true;
            history.failureStage = 'LOCAL';
            history.errorClass = 'ACCOUNT_SCOPE';
            history.retryEligible = true;
            history.state = 'PENDING';
            history.errorMessage = 'SERVER_ACCEPTED_ACCOUNT_SWITCH_REQUIRES_LOCAL_RECONCILIATION';
            history.updatedAt = new Date().toISOString();
            item.status = 'pending';
            item.retryCount = history.attemptCount;
            item.lastError = 'ACCOUNT_CHANGED_AFTER_SERVER_ACCEPTANCE: SERVER_ACCEPTED_ACCOUNT_SWITCH_REQUIRES_LOCAL_RECONCILIATION';
            item.payload = redactBinCredentialFromPayload(item.payload);
            await this.persistCommandState(item, history);
            syncEventEmitter.emit({
              type: 'rpc_finished',
              commandId: item.commandId,
              groupId: item.groupId,
              success: true,
              rpcReached: 'YES',
              timestamp: new Date().toISOString(),
            });
            syncEventEmitter.emit({
              type: 'command_status_changed',
              commandId: item.commandId,
              groupId: item.groupId,
              newState: 'PENDING',
              error: item.lastError,
              timestamp: new Date().toISOString(),
            });
          } else if (errMsg === 'ACTIVE_ACCOUNT_CHANGED_DURING_SYNC') {
            // The server-side actor guard refused dispatch, or the account changed
            // before a successful response. Keep the original idempotency key pending.
            history.rpcReached = rpcReachedForCommand;
            history.failureStage = rpcReachedForCommand ? 'LOCAL_GUARD' : 'LOCAL';
            history.errorClass = 'ACCOUNT_SCOPE';
            history.retryEligible = true;
            history.state = 'PENDING';
            history.errorMessage = errMsg;
            history.updatedAt = new Date().toISOString();
            item.status = 'pending';
            item.retryCount = history.attemptCount;
            item.lastError = rpcReachedForCommand
              ? `ACCOUNT_CHANGED_AFTER_SERVER_RESPONSE: ${errMsg}`
              : `ACCOUNT_CHANGED_BEFORE_SERVER_EXECUTION: ${errMsg}`;
            item.payload = redactBinCredentialFromPayload(item.payload);
            await this.persistCommandState(item, history);
            syncEventEmitter.emit({
              type: 'command_status_changed',
              commandId: item.commandId,
              groupId: item.groupId,
              newState: 'PENDING',
              error: item.lastError,
              timestamp: new Date().toISOString(),
            });
          } else if (rpcReachedForCommand && errMsg === 'ACTIVE_ACCOUNT_CHANGED_DURING_DAY_RECONCILIATION') {
            // The server accepted the command, but the account changed before its
            // canonical local IDs could be reconciled. Keep the exact idempotency
            // key and optimistic state pending; the owning account can replay the
            // same command and receive the cached server result without duplication.
            history.rpcReached = true;
            history.failureStage = 'LOCAL';
            history.errorClass = 'ACCOUNT_SCOPE';
            history.retryEligible = true;
            history.state = 'PENDING';
            history.errorMessage = errMsg;
            history.updatedAt = new Date().toISOString();
            item.status = 'pending';
            item.retryCount = history.attemptCount;
            item.lastError = `ACCOUNT_CHANGED_DURING_DAY_RECONCILIATION: ${errMsg}`;
            item.payload = redactBinCredentialFromPayload(item.payload);
            await this.persistCommandState(item, history);
            syncEventEmitter.emit({
              type: 'command_status_changed',
              commandId: item.commandId,
              groupId: item.groupId,
              newState: 'PENDING',
              error: item.lastError,
              timestamp: new Date().toISOString(),
            });
          } else {
            history.rpcReached = rpcReachedForCommand;
            history.failureStage = rpcReachedForCommand ? 'LOCAL' : 'TRANSPORT';
            history.errorClass = rpcReachedForCommand ? 'UNKNOWN' : 'NETWORK';
            history.retryEligible = !rpcReachedForCommand;
            history.state = rpcReachedForCommand ? 'CONFLICT' : 'FAILED';
            history.errorMessage = errMsg;
            history.updatedAt = new Date().toISOString();

            item.status = rpcReachedForCommand ? 'conflict' : 'pending';
            item.retryCount = history.attemptCount;
            item.lastError = `${rpcReachedForCommand ? 'LOCAL' : 'NETWORK'}: ${errMsg}`;
            item.payload = redactBinCredentialFromPayload(item.payload);
            await this.persistCommandState(item, history);

            syncEventEmitter.emit({
              type: 'rpc_finished',
              commandId: item.commandId,
              groupId: item.groupId,
              success: false,
              rpcReached: 'NO',
              timestamp: new Date().toISOString(),
            });
            syncEventEmitter.emit({
              type: 'command_failed',
              commandId: item.commandId,
              groupId: item.groupId,
              error: errMsg,
              timestamp: new Date().toISOString(),
            });
            syncEventEmitter.emit({
              type: 'command_status_changed',
              commandId: item.commandId,
              groupId: item.groupId,
              newState: history.state,
              error: errMsg,
              timestamp: new Date().toISOString(),
            });
          }
        } finally {
          this.markDiagnosticStage('command.cleanup_credentials', item.commandId);
          // Credentials are single-attempt, memory-only values. Any retry must
          // obtain a fresh user authorization; the Outbox never contains the BIN.
          clearTransientBinCredential(item.commandId, item.actorAdminId);
        }
        }
      }

      // Final authoritative pull closes the push/reconcile window. A successful
      // server command must be followed by the server's canonical row versions
      // before the cycle is considered fully synchronized. If this pull fails,
      // successful commands remain accepted and the next cycle retries the pull.
      try {
        this.markDiagnosticStage('sync.final_authoritative_pull');
        let finalState = await localDb.getSyncState('global');
        let finalCursor = finalState?.lastAppliedChangeSequence ?? 0;
        let finalPull = await pullForActiveAccount(finalCursor);
        const expectedGeneration = finalState?.resetGeneration;
        if (
          finalPull.serverResetGeneration === undefined ||
          expectedGeneration === undefined ||
          finalPull.serverResetGeneration !== expectedGeneration
        ) {
          throw new Error('FINAL_PULL_RESET_GENERATION_CHANGED: authoritative reconciliation required');
        }

        // Drain every scanned page, including pages containing only changes
        // hidden by tenant filtering. latestSequence is the server's scan cursor,
        // not necessarily the last sequence visible in this admin's response.
        while (true) {
          const sortedFinalChanges = [...finalPull.changes].sort((a, b) => a.sequenceId - b.sequenceId);
          const reportedPageCursor = finalPull.latestSequence;
          const pageCursor = reportedPageCursor === undefined || reportedPageCursor === null
            ? (sortedFinalChanges.length > 0 ? sortedFinalChanges[sortedFinalChanges.length - 1].sequenceId : finalCursor)
            : Number(reportedPageCursor);
          if (!Number.isSafeInteger(pageCursor) || pageCursor < finalCursor) {
            throw new Error('FINAL_PULL_INVALID_LATEST_SEQUENCE: invalid server scan cursor');
          }
          if (sortedFinalChanges.some((change, index) =>
            !Number.isSafeInteger(change.sequenceId) ||
            change.sequenceId <= finalCursor ||
            change.sequenceId > pageCursor ||
            (index > 0 && change.sequenceId <= sortedFinalChanges[index - 1].sequenceId)
          )) {
            throw new Error('FINAL_PULL_INVALID_SEQUENCE: returned page is not strictly ordered within cursor');
          }
          if (pageCursor === finalCursor) {
            if (sortedFinalChanges.length > 0) {
              throw new Error('FINAL_PULL_INVALID_SEQUENCE: changes returned without cursor progress');
            }
            break;
          }

          const pulledAt = new Date().toISOString();
          const nextFinalState = {
            ...(finalState || { table: 'global', lastAppliedChangeSequence: 0, lastPulledAt: '' }),
            lastAppliedChangeSequence: pageCursor,
            lastPulledAt: pulledAt,
            status: 'READY' as const,
            reconciliationRequired: false,
          };
          if (sortedFinalChanges.length > 0) {
            await localDb.runTransaction(['kvStore', 'syncState'], 'readwrite', (tx) => {
              for (const change of sortedFinalChanges) {
                if (this.onDeltaApplied) {
                  this.onDeltaApplied(change, tx);
                } else if (change.action === 'DELETE' || change.action === 'TOMBSTONE') {
                  localDb.removeWithTx(tx, change.entityType, change.entityId);
                } else {
                  localDb.setWithTx(tx, change.entityType, change.entityId, change.payload);
                }
              }
              localDb.setSyncStateWithTx(tx, nextFinalState);
            });
          } else {
            await localDb.runTransaction(['syncState'], 'readwrite', (tx) => {
              localDb.setSyncStateWithTx(tx, nextFinalState);
            });
          }
          pulledCount += sortedFinalChanges.length;
          finalCursor = pageCursor;
          finalState = nextFinalState;

          finalPull = await pullForActiveAccount(finalCursor);
          if (
            finalPull.serverResetGeneration === undefined ||
            finalPull.serverResetGeneration !== expectedGeneration
          ) {
            throw new Error('FINAL_PULL_RESET_GENERATION_CHANGED: authoritative reconciliation required');
          }
        }

        // The authoritative pull has now committed every available delta page.
        // Only now may accepted commands lose their optimistic overlays; if this pull
        // fails, the overlays remain visible and the next sync cycle retries hydration.
        const acceptedOutbox = (await localDb.listOutbox()).filter((entry) => Boolean(activeAdminId) && entry.actorAdminId === activeAdminId && entry.status === 'accepted');
        if (acceptedOutbox.length > 0) {
          await localDb.runTransaction(['kvStore', 'mutationSnapshots', 'optimisticOverlays'], 'readwrite', (tx) => {
            for (const entry of acceptedOutbox) {
              localDb.deleteMutationSnapshotWithTx(tx, entry.commandId);
              localDb.removeOverlaysForCommandWithTx(tx, entry.commandId);
            }
          });
        }

        // Even an empty final page is a successful server check. Persist READY
        // only after the pull succeeds; a failed pull must never look fully synced.
        const verifiedState = await localDb.getSyncState('global');
        await localDb.setSyncState({
          ...(verifiedState || { table: 'global', lastAppliedChangeSequence: finalCursor, lastPulledAt: '' }),
          lastAppliedChangeSequence: finalCursor,
          lastPulledAt: new Date().toISOString(),
          status: 'READY',
          reconciliationRequired: false,
        });
      } catch (finalPullError: any) {
        console.warn('Final authoritative sync pull failed; local sync state marked stale or reconciliation-required:', finalPullError);
        const generationChanged = String(finalPullError?.message || '').includes('FINAL_PULL_RESET_GENERATION_CHANGED');
        try {
          const currentState = await localDb.getSyncState('global');
          await localDb.setSyncState({
            ...(currentState || { table: 'global', lastAppliedChangeSequence: 0, lastPulledAt: '' }),
            status: generationChanged ? 'RECONCILIATION_REQUIRED' : 'STALE',
            reconciliationRequired: generationChanged,
          });
        } catch (checkpointError) {
          console.warn('Failed to persist final-pull status:', checkpointError);
        }
      }

      syncEventEmitter.emit({ type: 'sync_finished', pushed: pushedCount, pulled: pulledCount, timestamp: new Date().toISOString() });
      return { pushed: pushedCount, pulled: pulledCount };
    } catch (syncError) {
      // A thrown sync error must not leave the UI waiting forever for sync_finished
      // or make the last committed replica look current after a failed delta page.
      try {
        const currentState = await localDb.getSyncState('global');
        if (currentState?.status !== 'RECONCILIATION_REQUIRED' && currentState?.reconciliationRequired !== true) {
          await localDb.setSyncState({
            ...(currentState || { table: 'global', lastAppliedChangeSequence: 0, lastPulledAt: '' }),
            status: 'STALE',
          });
        }
      } catch (checkpointError) {
        console.warn('Failed to persist stale state after sync error:', checkpointError);
      }
      syncEventEmitter.emit({ type: 'sync_finished', pushed: pushedCount, pulled: pulledCount, timestamp: new Date().toISOString() });
      throw syncError;
    } finally {
      this.isSyncing = false;
      this.markDiagnosticStage('sync.finished');
    }
  }
}
