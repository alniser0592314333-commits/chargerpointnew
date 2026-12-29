/**
 * Canonical Supabase Sync Transport Adapter (Phase 1 Baseline)
 * Client-side safe, no service_role key, zero unsafe parent pre-upserts, strict egress bounds.
 */

import { ServerSyncTransport, SyncCommandRequest, SyncCommandResponse, SyncPullResponse, ChangeLogEntry } from './syncEngine';
import { invokeSupabaseRpc } from '../../services/supabase/client';

/**
 * Computes a deterministic string hash of a payload for idempotency verification
 */
export function computePayloadHash(payload: unknown): string {
  try {
    const str = typeof payload === 'string' ? payload : JSON.stringify(payload || {});
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash |= 0; // Convert to 32bit integer
    }
    return Math.abs(hash).toString(16).padStart(8, '0');
  } catch {
    return 'fallback_hash';
  }
}

/**
 * Supabase JS can return browser transport failures through its { error } result
 * instead of throwing. Without an HTTP status or PostgreSQL SQLSTATE, these
 * messages do not prove that the RPC reached Postgres.
 */
export function isSupabaseTransportFailure(
  error: string,
  httpStatus?: number,
  postgresSqlstate?: string
): boolean {
  if (httpStatus !== undefined || postgresSqlstate) return false;
  const normalized = String(error || '').trim().toLowerCase();
  // An aborted client request may already have committed on the server; keep
  // rpcReached conservative and let the same command ID be retried idempotently.
  if (normalized.startsWith('rpc_timeout_outcome_unknown:')) return false;
  return normalized === 'load failed' ||
    normalized.includes('failed to fetch') ||
    normalized.includes('network request failed') ||
    normalized.includes('network error') ||
    normalized.includes('connection reset') ||
    normalized.includes('connection lost') ||
    normalized.includes('econnrefused') ||
    normalized.includes('timeout');
}

export const SYNC_PULL_BATCH_SIZE = 500;

export class SupabaseSyncTransport implements ServerSyncTransport {
  constructor(private supabaseClientUrl?: string, private supabaseAnonKey?: string) {}

  async pushCommand(req: SyncCommandRequest): Promise<SyncCommandResponse> {
    try {
      const p = (req.payload || {}) as Record<string, any>;
      if (!String(req.actorAdminId || '').trim()) {
        return {
          success: false,
          error: 'EXPECTED_ACTOR_ADMIN_ID_REQUIRED',
          code: 'EXPECTED_ACTOR_ADMIN_ID_REQUIRED',
          errorClass: 'ACCOUNT_SCOPE',
          failureStage: 'LOCAL',
          rpcReached: false,
        };
      }
      const payloadHash = computePayloadHash(p);

      // 1. Primary Canonical Path: Server-Authoritative Semantic RPC
      // Note: NO pre-upserts. Missing server entities are properly caught by relational constraints.
      const { data: rpcData, error: rpcError } = await invokeSupabaseRpc<any>('execute_sync_command', {
        p_command_id: req.commandId,
        p_command_type: req.commandType,
        p_aggregate_type: null,
        p_aggregate_id: null,
        p_payload: {
          ...p,
          _expectedActorAdminId: req.actorAdminId,
          payloadHash,
          resetGeneration: req.resetGeneration !== undefined ? req.resetGeneration : null,
        },
        p_expected_version: req.expectedVersion ?? null,
      });

      if (!rpcError && rpcData) {
        // The RPC response is part of the server contract. HTTP/RPC reachability
        // alone is never success: a structured { success: false } response must
        // remain a failed command so the outbox can surface the real reason.
        const response = (Array.isArray(rpcData) ? rpcData[0] : rpcData) as any;
        if (response?.success !== true) {
          return {
            success: false,
            error: response?.error || response?.message || 'Server rejected sync command',
            code: response?.code,
            errorClass: response?.errorClass,
            failureStage: response?.failureStage || 'REMOTE_EXECUTION',
            rpcReached: true,
            serverVersion: response?.serverVersion,
            errorDetails: response?.details || response?.errorDetails,
            errorHint: response?.hint || response?.errorHint,
          };
        }

        return {
          success: true,
          serverVersion: typeof response.serverVersion === 'number'
            ? response.serverVersion
            : (req.expectedVersion !== undefined ? req.expectedVersion + 1 : undefined),
          result: response.result ?? response,
          rpcReached: true,
        };
      }

      if (rpcError) {
        let httpStatus: number | undefined;
        let postgresSqlstate: string | undefined;
        let constraintName: string | undefined;
        let errorDetails: string | undefined;
        let errorHint: string | undefined;

        const statusMatch = rpcError.match(/\[(\d{3})\]/);
        if (statusMatch) {
          httpStatus = parseInt(statusMatch[1], 10);
        }

        const jsonIdx = rpcError.indexOf('{');
        if (jsonIdx !== -1) {
          try {
            const jsonPart = rpcError.substring(jsonIdx);
            const parsed = JSON.parse(jsonPart);
            if (parsed.code) postgresSqlstate = String(parsed.code);
            if (parsed.details) errorDetails = String(parsed.details);
            if (parsed.hint) errorHint = String(parsed.hint);
            if (parsed.message) {
              const cMatch = String(parsed.message).match(/constraint "([^"]+)"/);
              if (cMatch) constraintName = cMatch[1];
            }
          } catch {}
        }

        const isAccountScopeErr = rpcError.includes('ACTIVE_ACCOUNT_CHANGED_DURING_SYNC') ||
          rpcError.includes('INVALID_EXPECTED_ACTOR_ADMIN_ID') ||
          rpcError.includes('EXPECTED_ACTOR_ADMIN_ID_REQUIRED');
        const isAuthErr =
          rpcError.includes('AUTH_TOKEN_MISSING') ||
          rpcError.includes('UNAUTHORIZED') ||
          rpcError.includes('Forbidden') ||
          rpcError.includes('Unauthorized') ||
          rpcError.includes('Authentication required');

        const isConflict =
          httpStatus === 409 ||
          rpcError.includes('Idempotency Conflict') ||
          rpcError.includes('VERSION_CONFLICT') ||
          postgresSqlstate === '23505';

        const isMissingBusinessDay = (postgresSqlstate === '23503' &&
          /business_days|orders_day_id_fkey/i.test(rpcError) &&
          /day_id|business_days/i.test(rpcError)) ||
          (postgresSqlstate === 'P0007' && /business day not found or closed/i.test(rpcError));
        const isConstraint =
          postgresSqlstate?.startsWith('23') ||
          rpcError.includes('violates foreign key') ||
          rpcError.includes('is not present in table');

        const transportFailure = isSupabaseTransportFailure(rpcError, httpStatus, postgresSqlstate);
        return {
          success: false,
          error: rpcError,
          code: isAccountScopeErr ? (rpcError.includes('EXPECTED_ACTOR_ADMIN_ID_REQUIRED') ? 'EXPECTED_ACTOR_ADMIN_ID_REQUIRED' : 'ACTIVE_ACCOUNT_CHANGED_DURING_SYNC') : isMissingBusinessDay ? 'MISSING_BUSINESS_DAY' : isAuthErr ? 'AUTH_REQUIRED' : isConflict ? (rpcError.includes('VERSION_CONFLICT') ? 'VERSION_CONFLICT' : 'IDEMPOTENCY_CONFLICT') : isConstraint ? 'DATABASE_CONSTRAINT' : undefined,
          errorClass: transportFailure ? 'NETWORK' : isAccountScopeErr ? 'ACCOUNT_SCOPE' : isMissingBusinessDay ? 'MISSING_BUSINESS_DAY' : isAuthErr ? 'AUTHENTICATION' : isConflict ? 'CONFLICT' : isConstraint ? 'DATABASE_CONSTRAINT' : undefined,
          failureStage: transportFailure ? 'TRANSPORT' : isAccountScopeErr ? 'LOCAL_GUARD' : isMissingBusinessDay ? 'REMOTE_EXECUTION' : 'RPC',
          rpcReached: !transportFailure,
          httpStatus,
          postgresSqlstate,
          constraintName,
          errorDetails,
          errorHint,
        };
      }

      return {
        success: false,
        error: 'Unknown error during execute_sync_command',
        rpcReached: true,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Sync push failed',
        rpcReached: false,
        failureStage: 'TRANSPORT',
        errorClass: 'NETWORK',
      };
    }
  }

  /**
   * Pull one bounded page of canonical deltas.
   * One RPC reads both the change page and reset generation from the same
   * PostgreSQL snapshot. Failed reads throw instead of masquerading as an empty
   * successful page, so callers never mistake outages for "no changes".
   */
  async pullChanges(
    cursor: number,
    limit: number = SYNC_PULL_BATCH_SIZE
  ): Promise<SyncPullResponse> {
    const batchLimit = Math.min(Math.max(1, limit), SYNC_PULL_BATCH_SIZE);
    const { data: rpcData, error: rpcError } = await invokeSupabaseRpc<any>('pull_canonical_changes', {
      p_since_sequence: cursor,
      p_limit: batchLimit,
    });
    if (rpcError) throw new Error(`CHANGE_LOG_PULL_FAILED: ${rpcError}`);
    const response = (Array.isArray(rpcData) ? rpcData[0] : rpcData) as any;
    if (!response || !Array.isArray(response.changes)) throw new Error('CHANGE_LOG_PULL_INVALID_RESPONSE: expected changes array');
    if (response.serverResetGeneration === null || response.serverResetGeneration === undefined) {
      throw new Error('RESET_GENERATION_READ_FAILED: missing generation');
    }
    const serverResetGeneration = Number(response.serverResetGeneration);
    if (!Number.isFinite(serverResetGeneration)) throw new Error('RESET_GENERATION_READ_FAILED: invalid generation');

    const changes: ChangeLogEntry[] = response.changes.map((row: any) => ({
      sequenceId: Number(row.sequence_id ?? row.sequenceId),
      entityType: row.entity_type ?? row.entityType,
      entityId: row.entity_id ?? row.entityId,
      action: row.action,
      payload: row.payload,
      version: row.version !== null && row.version !== undefined ? Number(row.version) : undefined,
      changedAt: row.changed_at ?? row.changedAt,
    }));
    if (changes.some(change => !Number.isSafeInteger(change.sequenceId) || change.sequenceId <= cursor)) {
      throw new Error('CHANGE_LOG_PULL_INVALID_SEQUENCE: returned sequence is not greater than cursor');
    }
    // The server cursor may advance over purchase changes owned by other admins.
    // Those rows are intentionally omitted from this account's feed, but must
    // not be fetched repeatedly on every sync cycle.
    const latestSequence = Number(response.latestSequence ?? (changes.length > 0 ? Math.max(...changes.map(change => change.sequenceId)) : cursor));
    if (!Number.isSafeInteger(latestSequence) || latestSequence < cursor || changes.some(change => change.sequenceId > latestSequence)) {
      throw new Error('CHANGE_LOG_PULL_INVALID_LATEST_SEQUENCE: invalid server cursor');
    }
    return { changes, latestSequence, serverResetGeneration };
  }
}
