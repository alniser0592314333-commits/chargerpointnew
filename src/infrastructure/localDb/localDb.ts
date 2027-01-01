/**
 * IndexedDB Local Database Implementation for Offline Persistence with Memory Fallback
 */

import { ID, Timestamp } from '../../types/common';

/**
 * Physical IndexedDB object stores. Logical domain tables (customers, orders,
 * orderNumberReservations, customerRepairQueue, etc.) are keys inside kvStore
 * and must never be passed to runTransaction as physical store names.
 */
export type LocalDbObjectStoreName =
  | 'outbox'
  | 'syncHistory'
  | 'syncState'
  | 'kvStore'
  | 'backupSnapshots'
  | 'mutationSnapshots'
  | 'optimisticOverlays'
  | 'syncEngineArchives';

export interface OutboxRecord {
  commandId: ID;
  commandType: string;
  aggregateType: string;
  aggregateId: ID;
  mutationKey?: string;
  payload: unknown;
  payloadHash?: string;
  expectedVersion?: number;
  createdAt: Timestamp;
  deviceId: ID;
  actorAdminId: ID;
  status: 'pending' | 'PENDING_RECONCILIATION' | 'READY' | 'syncing' | 'accepted' | 'rejected' | 'conflict' | 'blocked';
  retryCount: number;
  lastError?: string;
  nextRetryAt?: Timestamp;
  serverProcessedAt?: Timestamp;
  correlationId?: ID;
  groupId?: string;
  dependencyCommandId?: ID;
  dependencyCommandIds?: ID[];
  dependencies?: ID[];
  priority?: number;
  resetGeneration?: number;
}


export interface MutationSnapshotItem {
  table: string;
  id: ID;
  previousRecord: any | null;
  existed: boolean;
}

export interface MutationSnapshotRecord {
  commandId: ID;
  mutationKey?: string;
  createdAt: Timestamp;
  records?: Array<{
    table: string;
    id: ID;
    existed: boolean;
    data?: unknown;
  }>;
  items?: MutationSnapshotItem[];
}

export type SyncStatus = 'READY' | 'RECONCILIATION_REQUIRED' | 'STALE' | 'INITIALIZING' | 'CLOUD_RESET_PENDING';

export interface SyncHistoryRecord {
  historyId: ID;
  commandId: ID;
  groupId?: string;
  commandType: string;
  entityType: string;
  entityId: ID;
  state:
    | 'PENDING'
    | 'READY'
    | 'WAITING_DEPENDENCY'
    | 'SYNCING'
    | 'ATTEMPTING'
    | 'SUCCEEDED'
    | 'SUCCESS'
    | 'FAILED_RETRYABLE'
    | 'FAILED_PERMANENT'
    | 'FAILED'
    | 'CONFLICT'
    | 'BLOCKED';
  createdAt: Timestamp;
  updatedAt: Timestamp;
  attemptCount: number;
  lastAttemptAt?: Timestamp;
  completedAt?: Timestamp;
  errorClass?: string;
  errorMessage?: string;
  errorDetails?: string;
  errorHint?: string;
  failureStage?: string;
  rpcReached?: boolean;
  retryEligible?: boolean;
  nextRetryAt?: Timestamp;
  httpStatus?: number;
  postgresSqlstate?: string;
  constraintName?: string;
  dependencyCommandId?: ID;
  dependencyCommandIds?: ID[];
  dependencies?: ID[];
  dependencyEntityType?: string;
  dependencyEntityId?: ID;
  priority?: number;
}

export interface SyncStateRecord {
  table: string;
  lastAppliedChangeSequence: number;
  lastPulledAt: Timestamp;
  resetGeneration?: number;
  reconciliationRequired?: boolean;
  /** True only after an intentional cloud business-data reset. Local data is preserved and automatic sync/pull is blocked until explicit Local -> Online replacement. */
  cloudResetPending?: boolean;
  status?: SyncStatus;
}

export type BackupSourceType = 'ONLINE' | 'OFFLINE' | 'CONSOLIDATED' | 'IMPORTED';

export interface BackupSnapshotData {
  customers: any[];
  businessDays: any[];
  orders: any[];
  orderItems: any[];
  financialLedger: any[];
  payments: any[];
  paymentAllocations: any[];
  deviceTypes: any[];
  goals?: any[];
  goalRequests?: any[];
  purchaseSuppliers?: any[];
  purchaseItems?: any[];
  purchasePaymentMethods?: any[];
  purchaseMonths?: any[];
  purchaseWeeks?: any[];
  purchaseDays?: any[];
  purchaseOrders?: any[];
  qrTokens?: any[];
  orderNumberReservations?: any[];
  // Exact local outbox checkpoint. Required to restore an offline snapshot
  // without losing unsynced work that was present when the backup was taken.
  outbox?: OutboxRecord[];
  syncHistory?: SyncHistoryRecord[];
  syncState?: SyncStateRecord | null;
  // Recovery-critical local metadata. These are part of an exact offline restore.
  deletedDeviceTypeMarkers?: any[];
  mutationSnapshots?: MutationSnapshotRecord[];
  // Exact optimistic UI overlays checkpointed with offline backups.
  optimisticOverlays?: OptimisticOverlayRecord[];
  changeLog?: any[];
  systemSettings?: any[];
  authoritativeCheckpoint?: { checkpointId?: string; checkpointSequence?: number; integrityHash?: string; authoritativeMaxSequence?: number };
  consolidationMetadata?: {
    onlineRecordCount: number;
    offlineRecordCount: number;
    reconciledCount: number;
    unresolvedConflicts: Array<{
      entityType: string;
      entityId: ID;
      reason: string;
      onlineVersion?: unknown;
      offlineVersion?: unknown;
    }>;
  };
}

export interface BackupSnapshotRecord {
  snapshotId: ID;
  snapshotName: string;
  createdAt: Timestamp;
  sourceType: BackupSourceType;
  schemaVersion: number;
  snapshotVersion: number;
  createdBy?: {
    id: ID;
    username: string;
    fullName?: string;
  };
  status: 'COMPLETED' | 'FAILED' | 'PARTIAL';
  metadata: {
    recordCounts: Record<string, number>;
    totalEntities: number;
    checksum: string;
    description?: string;
  };
  data: BackupSnapshotData;
}

const cloneForRollback = <T>(value: T): T => {
  if (typeof structuredClone === 'function') return structuredClone(value);
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
};

export interface OptimisticOverlayRecord {
  commandId: ID;
  mutationKey: string;
  entityType: string;
  entityId: ID;
  operation: 'CREATE' | 'PATCH' | 'DELETE';
  patch?: Record<string, unknown> | null;
  entityPayload?: Record<string, unknown> | null;
  sequence: number;
  createdAt: Timestamp;
  dependencyCommandId?: ID;
  status: 'PENDING' | 'ACCEPTED' | 'REJECTED';
}


export interface SyncEngineRecoveryArchive {
  archiveId: string;
  createdAt: string;
  schemaVersion: 1;
  outbox: OutboxRecord[];
  syncHistory: SyncHistoryRecord[];
  syncState: SyncStateRecord[];
  mutationSnapshots: MutationSnapshotRecord[];
  optimisticOverlays: OptimisticOverlayRecord[];
  customerRepairQueue: any[];
  diagnosticJournal: Array<{ recordedAt: string; event: unknown }>;
  counts: { outbox: number; syncHistory: number; syncState: number; mutationSnapshots: number; optimisticOverlays: number; customerRepairQueue: number; diagnosticJournal: number };
}

export class IndexedDBLocalDatabase {
  private dbName = 'OrderSystemOfflineDB';
  private dbVersion = 6;
  private db: IDBDatabase | null = null;
  private memoryFallback = new Map<string, Map<ID, any>>();
  private memoryOutbox = new Map<ID, OutboxRecord>();
  private memorySyncState = new Map<string, SyncStateRecord>();
  private memorySyncHistory = new Map<ID, SyncHistoryRecord>();
  private memorySnapshots = new Map<ID, BackupSnapshotRecord>();
  private memoryMutationSnapshots = new Map<ID, MutationSnapshotRecord>();
  private memoryOverlays = new Map<ID, OptimisticOverlayRecord>();
  private overlaySequence = 0;
  private isBrowser = typeof window !== 'undefined' && typeof indexedDB !== 'undefined';
  private hydrationPromise: Promise<void> | null = null;
  private isHydrated = false;
  private historyHydrationComplete = false;

  async init(): Promise<void> {
    if (!this.isBrowser) {
      this.isHydrated = true;
      this.historyHydrationComplete = true;
      return;
    }
    if (this.isHydrated && this.db) return;
    if (this.hydrationPromise) return this.hydrationPromise;

    this.isHydrated = false;
    const initialization = new Promise<void>((resolve, reject) => {
      let settled = false;
      let openedDb: IDBDatabase | null = null;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        this.isHydrated = false;
        this.historyHydrationComplete = false;
        if (openedDb) {
          try { openedDb.close(); } catch {}
        }
        if (this.db === openedDb) this.db = null;
        reject(error instanceof Error ? error : new Error(String(error || 'LOCAL_DB_INITIALIZATION_FAILED')));
      };

      try {
        const request = indexedDB.open(this.dbName, this.dbVersion);
        request.onerror = () => fail(request.error || new Error('LOCAL_DB_OPEN_FAILED'));
        request.onblocked = () => {
          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
            window.dispatchEvent(new CustomEvent('chargerpoint:indexeddb-blocked', {
              detail: { databaseName: this.dbName, requestedVersion: this.dbVersion },
            }));
          }
          // An explicit browser lifecycle event, not a timer. Fail the inspection
          // so the UI can identify the blocking tab and allow a safe retry.
          // If this request later succeeds, onsuccess closes its late connection.
          fail(new Error('LOCAL_DB_UPGRADE_BLOCKED: close older ChargerPoint tabs/windows, then retry'));
        };
        request.onupgradeneeded = (event) => {
          const db = (event.target as IDBOpenDBRequest).result;
          if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'commandId' });
          if (!db.objectStoreNames.contains('syncHistory')) db.createObjectStore('syncHistory', { keyPath: 'historyId' });
          if (!db.objectStoreNames.contains('syncState')) db.createObjectStore('syncState', { keyPath: 'table' });
          if (!db.objectStoreNames.contains('kvStore')) db.createObjectStore('kvStore');
          if (!db.objectStoreNames.contains('backupSnapshots')) db.createObjectStore('backupSnapshots', { keyPath: 'snapshotId' });
          if (!db.objectStoreNames.contains('mutationSnapshots')) db.createObjectStore('mutationSnapshots', { keyPath: 'commandId' });
          if (!db.objectStoreNames.contains('optimisticOverlays')) db.createObjectStore('optimisticOverlays', { keyPath: 'commandId' });
          if (!db.objectStoreNames.contains('syncEngineArchives')) db.createObjectStore('syncEngineArchives', { keyPath: 'archiveId' });
        };
        request.onsuccess = () => {
          openedDb = request.result;
          if (settled) {
            openedDb.close();
            return;
          }
          this.db = openedDb;
          openedDb.onversionchange = (event) => {
            openedDb?.close();
            if (this.db === openedDb) {
              this.db = null;
              this.isHydrated = false;
              this.historyHydrationComplete = false;
              this.hydrationPromise = null;
            }
            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
              window.dispatchEvent(new CustomEvent('chargerpoint:indexeddb-versionchange', {
                detail: { databaseName: this.dbName, oldVersion: event.oldVersion, newVersion: event.newVersion },
              }));
            }
            fail(new Error('LOCAL_DB_VERSION_CHANGE_REOPEN_REQUIRED'));
          };

          this.hydrateFromIndexedDB(openedDb).then(() => {
            if (settled) return;
            if (this.db !== openedDb) {
              fail(new Error('LOCAL_DB_CONNECTION_CHANGED_DURING_HYDRATION'));
              return;
            }
            settled = true;
            this.isHydrated = true;
            resolve();
          }).catch(fail);
        };
      } catch (error) {
        fail(error);
      }
    });

    this.hydrationPromise = initialization;
    try {
      await initialization;
    } catch (error) {
      if (this.hydrationPromise === initialization) this.hydrationPromise = null;
      throw error;
    }
  }

  async ensureHydrated(): Promise<void> {
    if (!this.isBrowser) {
      if (!this.isHydrated) await this.init();
      return;
    }
    if (this.isHydrated && this.db) return;
    await this.init();
    if (!this.db || !this.isHydrated) {
      throw new Error('LOCAL_DB_NOT_READY: IndexedDB connection and hydration are required');
    }
  }

  private async readStoresAtomically(db: IDBDatabase, storeNames: string[]): Promise<Map<string, any[]>> {
    const records = new Map<string, any[]>();
    if (storeNames.length === 0) return records;
    await new Promise<void>((resolve, reject) => {
      let tx: IDBTransaction;
      try {
        tx = db.transaction(storeNames, 'readonly');
        for (const name of storeNames) {
          const request = tx.objectStore(name).getAll();
          request.onsuccess = () => records.set(name, request.result || []);
          request.onerror = () => reject(request.error || new Error('LOCAL_DB_READ_FAILED:' + name));
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('LOCAL_DB_READ_TRANSACTION_FAILED'));
        tx.onabort = () => reject(tx.error || new Error('LOCAL_DB_READ_TRANSACTION_ABORTED'));
      } catch (error) {
        reject(error);
      }
    });
    return records;
  }

  private async hydrateFromIndexedDB(db: IDBDatabase): Promise<void> {
    // Archive stores are intentionally excluded: they are not part of the live
    // read model and may contain large forensic snapshots.
    const hydrationStores = [
      'kvStore', 'outbox', 'syncState', 'syncHistory',
      'backupSnapshots', 'mutationSnapshots', 'optimisticOverlays',
    ].filter((name) => db.objectStoreNames.contains(name));
    const records = await this.readStoresAtomically(db, hydrationStores);
    const nextFallback = new Map<string, Map<ID, any>>();
    const nextOutbox = new Map<ID, OutboxRecord>();
    const nextSyncState = new Map<string, SyncStateRecord>();
    const nextHistory = new Map<ID, SyncHistoryRecord>();
    const nextSnapshots = new Map<ID, BackupSnapshotRecord>();
    const nextMutationSnapshots = new Map<ID, MutationSnapshotRecord>();
    const nextOverlays = new Map<ID, OptimisticOverlayRecord>();
    let nextOverlaySequence = 0;

    for (const val of records.get('kvStore') || []) {
      if (val && val.table && val.id !== undefined && val.id !== null) {
        if (!nextFallback.has(val.table)) nextFallback.set(val.table, new Map());
        nextFallback.get(val.table)!.set(val.id, val.item);
      }
    }
    for (const val of records.get('outbox') || []) if (val?.commandId) nextOutbox.set(val.commandId, val);
    for (const val of records.get('syncState') || []) if (val?.table) nextSyncState.set(val.table, val);
    for (const val of records.get('syncHistory') || []) {
      if (!val) continue;
      if (val.historyId) nextHistory.set(val.historyId, val);
      if (val.commandId) nextHistory.set(val.commandId, val);
      if (val.entityId) nextHistory.set(val.entityId, val);
    }
    for (const val of records.get('backupSnapshots') || []) if (val?.snapshotId) nextSnapshots.set(val.snapshotId, val);
    for (const val of records.get('mutationSnapshots') || []) if (val?.commandId) nextMutationSnapshots.set(val.commandId, val);
    for (const val of records.get('optimisticOverlays') || []) {
      if (val?.commandId) {
        nextOverlays.set(val.commandId, val);
        nextOverlaySequence = Math.max(nextOverlaySequence, Number(val.sequence) || 0);
      }
    }
    if (this.db !== db) throw new Error('LOCAL_DB_CONNECTION_CHANGED_DURING_HYDRATION');
    this.memoryFallback = nextFallback;
    this.memoryOutbox = nextOutbox;
    this.memorySyncState = nextSyncState;
    this.memorySyncHistory = nextHistory;
    this.memorySnapshots = nextSnapshots;
    this.memoryMutationSnapshots = nextMutationSnapshots;
    this.memoryOverlays = nextOverlays;
    this.overlaySequence = nextOverlaySequence;
    this.historyHydrationComplete = true;
    // Hydration is read-only. Orphan snapshots remain forensic recovery evidence.
  }

  private getMemoryTable(table: string): Map<ID, any> {
    if (!this.memoryFallback.has(table)) {
      this.memoryFallback.set(table, new Map());
    }
    return this.memoryFallback.get(table)!;
  }

  /**
   * Synchronous presence check for canonical rows already loaded into the local
   * cache. The sync read model can contain optimistic entities that have no
   * persisted canonical row yet, so version comparisons alone are insufficient.
   */
  hasCachedRecord(table: string, id: ID): boolean {
    return this.getMemoryTable(table).has(id);
  }

  async get<T>(table: string, id: ID): Promise<T | null> {
    await this.ensureHydrated();
    const tableMap = this.getMemoryTable(table);
    if (tableMap.has(id)) {
      return tableMap.get(id);
    }
    if (this.db && this.db.objectStoreNames.contains('kvStore')) {
      return new Promise((resolve) => {
        try {
          const tx = this.db!.transaction('kvStore', 'readonly');
          const store = tx.objectStore('kvStore');
          const req = store.get(`${table}:${id}`);
          req.onsuccess = () => {
            if (req.result && req.result.item) {
              tableMap.set(id, req.result.item);
              resolve(req.result.item as T);
            } else {
              resolve(null);
            }
          };
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    }
    return null;
  }

  async set<T>(table: string, id: ID, item: T): Promise<void> {
    await this.runTransaction(['kvStore'], 'readwrite', (tx) => this.setWithTx(tx, table, id, item));
  }

  async remove(table: string, id: ID): Promise<void> {
    await this.runTransaction(['kvStore'], 'readwrite', (tx) => this.removeWithTx(tx, table, id));
  }

    async captureRecoverySnapshot(): Promise<{
    tables: Record<string, any[]>;
    outbox: OutboxRecord[];
    syncHistory: SyncHistoryRecord[];
    syncState: SyncStateRecord | null;
    mutationSnapshots: MutationSnapshotRecord[];
    optimisticOverlays: OptimisticOverlayRecord[];
  }> {
    await this.ensureHydrated();
    const clone = <T>(value: T): T => cloneForRollback(value);
    const tableNames = [
      'customers','customerRepairQueue','businessDays','orders','orderItems','financialLedger','payments',
      'paymentAllocations','deviceTypes','goals','goalRequests','qr_tokens','qrTokens',
      'orderNumberReservations','deletedDeviceTypeMarkers','changeLog','purchaseSuppliers','purchaseItems','purchasePaymentMethods','purchaseMonths','purchaseWeeks','purchaseDays','purchaseOrders'
    ];
    const tables: Record<string, any[]> = {};
    for (const name of tableNames) {
      tables[name] = Array.from(this.getMemoryTable(name).values()).map(clone);
    }
    const uniqueHistory = new Map<string, SyncHistoryRecord>();
    for (const h of this.memorySyncHistory.values()) {
      const key = h.historyId || h.commandId || h.entityId;
      if (key) uniqueHistory.set(String(key), clone(h));
    }
    return {
      tables,
      outbox: Array.from(this.memoryOutbox.values()).map(clone),
      syncHistory: Array.from(uniqueHistory.values()),
      syncState: clone(this.memorySyncState.get('global') || null),
      mutationSnapshots: Array.from(this.memoryMutationSnapshots.values()).map(clone),
      optimisticOverlays: Array.from(this.memoryOverlays.values()).map(clone),
    };
  }


  async captureSyncEngineRecoveryArchive(
    archiveId: string,
    diagnosticJournal: Array<{ recordedAt: string; event: unknown }> = []
  ): Promise<SyncEngineRecoveryArchive> {
    await this.ensureHydrated();
    if (!archiveId.trim()) throw new Error('SYNC_RECOVERY_ARCHIVE_ID_REQUIRED');
    if (!this.db) throw new Error('SYNC_ENGINE_PERSISTENCE_UNAVAILABLE');

    // The recovery archive must describe the durable database, not this tab's
    // in-memory projection. getSyncState('global') may synthesize a default
    // checkpoint in memory without persisting it; archiving that phantom row
    // makes the later IndexedDB read/write verification fail despite no write.
    const requiredStores = ['outbox', 'syncHistory', 'mutationSnapshots', 'optimisticOverlays', 'syncState', 'kvStore'];
    const missingStores = requiredStores.filter(name => !this.db!.objectStoreNames.contains(name));
    if (missingStores.length) throw new Error('SYNC_ENGINE_REQUIRED_STORE_MISSING: ' + missingStores.join(','));

    const durable = await new Promise<{
      outbox: OutboxRecord[];
      syncHistory: SyncHistoryRecord[];
      mutationSnapshots: MutationSnapshotRecord[];
      optimisticOverlays: OptimisticOverlayRecord[];
      syncState: SyncStateRecord[];
      customerRepairQueue: unknown[];
    }>((resolve, reject) => {
      let settled = false;
      const result = {
        outbox: [] as OutboxRecord[],
        syncHistory: [] as SyncHistoryRecord[],
        mutationSnapshots: [] as MutationSnapshotRecord[],
        optimisticOverlays: [] as OptimisticOverlayRecord[],
        syncState: [] as SyncStateRecord[],
        customerRepairQueue: [] as unknown[],
      };
      let pendingReads = 6;
      const finishRead = () => {
        pendingReads -= 1;
        if (pendingReads === 0 && !settled) {
          // Resolve only after tx completion below; all six reads belong to
          // the same IndexedDB snapshot.
        }
      };
      try {
        const tx = this.db!.transaction(requiredStores, 'readonly');
        const readAll = <T,>(
          name: 'outbox' | 'syncHistory' | 'mutationSnapshots' | 'optimisticOverlays' | 'syncState',
          assign: (rows: T[]) => void
        ) => {
          const request = tx.objectStore(name).getAll();
          request.onsuccess = () => {
            assign((request.result || []) as T[]);
            finishRead();
          };
          request.onerror = () => {
            try { tx.abort(); } catch {}
            if (!settled) {
              settled = true;
              reject(request.error || new Error('SYNC_ENGINE_ARCHIVE_READ_FAILED:' + name));
            }
          };
        };
        readAll<OutboxRecord>('outbox', rows => { result.outbox = rows; });
        readAll<SyncHistoryRecord>('syncHistory', rows => { result.syncHistory = rows; });
        readAll<MutationSnapshotRecord>('mutationSnapshots', rows => { result.mutationSnapshots = rows; });
        readAll<OptimisticOverlayRecord>('optimisticOverlays', rows => { result.optimisticOverlays = rows; });
        readAll<SyncStateRecord>('syncState', rows => { result.syncState = rows; });
        const range = IDBKeyRange.bound('customerRepairQueue:', 'customerRepairQueue:\uffff');
        const cursorRequest = tx.objectStore('kvStore').openCursor(range);
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (cursor) {
            const row = cursor.value as { item?: unknown };
            result.customerRepairQueue.push(row?.item);
            cursor.continue();
          } else {
            finishRead();
          }
        };
        cursorRequest.onerror = () => {
          try { tx.abort(); } catch {}
          if (!settled) {
            settled = true;
            reject(cursorRequest.error || new Error('SYNC_ENGINE_ARCHIVE_READ_FAILED:customerRepairQueue'));
          }
        };
        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve(result);
        };
        tx.onerror = () => {
          if (!settled) {
            settled = true;
            reject(tx.error || new Error('SYNC_ENGINE_ARCHIVE_READ_TRANSACTION_FAILED'));
          }
        };
        tx.onabort = () => {
          if (!settled) {
            settled = true;
            reject(tx.error || new Error('SYNC_ENGINE_ARCHIVE_READ_TRANSACTION_ABORTED'));
          }
        };
      } catch (error) {
        if (!settled) {
          settled = true;
          reject(error);
        }
      }
    });

    const archive: SyncEngineRecoveryArchive = {
      archiveId,
      createdAt: new Date().toISOString(),
      schemaVersion: 1,
      outbox: durable.outbox.map(cloneForRollback),
      syncHistory: durable.syncHistory.map(cloneForRollback),
      syncState: durable.syncState.map(cloneForRollback),
      mutationSnapshots: durable.mutationSnapshots.map(cloneForRollback),
      optimisticOverlays: durable.optimisticOverlays.map(cloneForRollback),
      customerRepairQueue: durable.customerRepairQueue.map(cloneForRollback),
      diagnosticJournal: diagnosticJournal.map(cloneForRollback),
      counts: {
        outbox: durable.outbox.length,
        syncHistory: durable.syncHistory.length,
        syncState: durable.syncState.length,
        mutationSnapshots: durable.mutationSnapshots.length,
        optimisticOverlays: durable.optimisticOverlays.length,
        customerRepairQueue: durable.customerRepairQueue.length,
        diagnosticJournal: diagnosticJournal.length,
      },
    };
    return archive;
  }

  /** Persist a forensic copy of engine-only state outside active sync stores. */
  async saveSyncEngineRecoveryArchive(archive: SyncEngineRecoveryArchive): Promise<void> {
    await this.ensureHydrated();
    if (!this.db || !this.db.objectStoreNames.contains('syncEngineArchives')) {
      throw new Error('SYNC_RECOVERY_ARCHIVE_STORE_UNAVAILABLE');
    }
    const safeArchive = cloneForRollback(archive);
    await new Promise<void>((resolve, reject) => {
      try {
        const tx = this.db!.transaction('syncEngineArchives', 'readwrite');
        tx.objectStore('syncEngineArchives').put(safeArchive);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('SYNC_RECOVERY_ARCHIVE_WRITE_FAILED'));
        tx.onabort = () => reject(tx.error || new Error('SYNC_RECOVERY_ARCHIVE_WRITE_ABORTED'));
      } catch (error) { reject(error); }
    });
    const verified = await this.getSyncEngineRecoveryArchive(archive.archiveId);
    if (!verified || verified.counts.outbox !== archive.counts.outbox ||
        verified.counts.syncHistory !== archive.counts.syncHistory ||
        verified.counts.syncState !== archive.counts.syncState ||
        verified.counts.mutationSnapshots !== archive.counts.mutationSnapshots ||
        verified.counts.optimisticOverlays !== archive.counts.optimisticOverlays ||
        verified.counts.customerRepairQueue !== archive.counts.customerRepairQueue ||
        verified.counts.diagnosticJournal !== archive.counts.diagnosticJournal) {
      throw new Error('SYNC_RECOVERY_ARCHIVE_READBACK_MISMATCH');
    }
  }

  async getSyncEngineRecoveryArchive(archiveId: string): Promise<SyncEngineRecoveryArchive | null> {
    await this.ensureHydrated();
    if (!this.db || !this.db.objectStoreNames.contains('syncEngineArchives')) return null;
    return new Promise((resolve, reject) => {
      try {
        const tx = this.db!.transaction('syncEngineArchives', 'readonly');
        const req = tx.objectStore('syncEngineArchives').get(archiveId);
        req.onsuccess = () => resolve(req.result ? cloneForRollback(req.result as SyncEngineRecoveryArchive) : null);
        req.onerror = () => reject(req.error || new Error('SYNC_RECOVERY_ARCHIVE_READ_FAILED'));
      } catch (error) { reject(error); }
    });
  }

  /** Clear active engine queues only after the exported ZIP archive is verified; keep authoritative pull cursors/reset generation. */
  async clearSyncEngineActiveStateAfterArchive(archiveInput: string | SyncEngineRecoveryArchive): Promise<void> {
    const archive = typeof archiveInput === 'string'
      ? await this.getSyncEngineRecoveryArchive(archiveInput)
      : cloneForRollback(archiveInput);
    if (!archive) throw new Error('SYNC_RECOVERY_ARCHIVE_REQUIRED');
    if (archive.schemaVersion !== 1 || archive.counts.outbox !== archive.outbox.length ||
        archive.counts.syncHistory !== archive.syncHistory.length ||
        archive.counts.syncState !== archive.syncState.length ||
        archive.counts.mutationSnapshots !== archive.mutationSnapshots.length ||
        archive.counts.optimisticOverlays !== archive.optimisticOverlays.length ||
        archive.counts.customerRepairQueue !== archive.customerRepairQueue.length ||
        archive.counts.diagnosticJournal !== archive.diagnosticJournal.length) {
      throw new Error('SYNC_RECOVERY_ARCHIVE_INTEGRITY_INVALID');
    }
    if (!this.db) throw new Error('SYNC_ENGINE_PERSISTENCE_UNAVAILABLE');
    const requiredStores = ['outbox', 'syncHistory', 'mutationSnapshots', 'optimisticOverlays', 'syncState', 'kvStore'];
    if (requiredStores.some(name => !this.db!.objectStoreNames.contains(name))) {
      throw new Error('SYNC_ENGINE_REQUIRED_STORE_MISSING');
    }
    const sameRecords = (actual: unknown[], archived: unknown[]) => {
      const normalize = (items: unknown[]) => items.map(item => JSON.stringify(item)).sort();
      return JSON.stringify(normalize(actual)) === JSON.stringify(normalize(archived));
    };
    const resetStates = archive.syncState.map(state => ({
      ...state,
      status: state.cloudResetPending ? 'CLOUD_RESET_PENDING' as SyncStatus
        : state.reconciliationRequired ? 'RECONCILIATION_REQUIRED' as SyncStatus
        : 'READY' as SyncStatus,
    }));
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let abortReason: Error | null = null;
      try {
        // This single readwrite transaction is the only authority for deciding
        // whether the durable state still matches the exported ZIP. Do not
        // compare against in-memory maps first: they can contain synthesized
        // defaults or stale projections from another tab.
        const tx = this.db!.transaction(requiredStores, 'readwrite');
        const current: {
          outbox: OutboxRecord[];
          syncHistory: SyncHistoryRecord[];
          mutationSnapshots: MutationSnapshotRecord[];
          optimisticOverlays: OptimisticOverlayRecord[];
          syncState: SyncStateRecord[];
          customerRepairQueue: unknown[];
        } = {
          outbox: [], syncHistory: [], mutationSnapshots: [], optimisticOverlays: [],
          syncState: [], customerRepairQueue: [],
        };
        let pendingReads = 6;
        const finishRead = () => {
          pendingReads -= 1;
          if (pendingReads !== 0) return;
          const changedSections: string[] = [];
          if (!sameRecords(current.outbox, archive.outbox)) changedSections.push('outbox');
          if (!sameRecords(current.syncHistory, archive.syncHistory)) changedSections.push('syncHistory');
          if (!sameRecords(current.mutationSnapshots, archive.mutationSnapshots)) changedSections.push('mutationSnapshots');
          if (!sameRecords(current.optimisticOverlays, archive.optimisticOverlays)) changedSections.push('optimisticOverlays');
          if (!sameRecords(current.syncState, archive.syncState)) changedSections.push('syncState');
          if (!sameRecords(current.customerRepairQueue, archive.customerRepairQueue)) changedSections.push('customerRepairQueue');
          if (changedSections.length) {
            const counts = Object.entries(current).map(([key, rows]) => key + '=' + rows.length).join(',');
            abortReason = new Error(
              'SYNC_ENGINE_CHANGED_AFTER_ARCHIVE: sections=' + changedSections.join(',') +
              '; archivedCounts=' + JSON.stringify(archive.counts) +
              '; currentCounts=' + counts
            );
            tx.abort();
            return;
          }
          for (const name of ['outbox', 'syncHistory', 'mutationSnapshots', 'optimisticOverlays']) {
            tx.objectStore(name).clear();
          }
          const syncStateStore = tx.objectStore('syncState');
          syncStateStore.clear();
          for (const state of resetStates) syncStateStore.put(state);
          tx.objectStore('kvStore').delete(IDBKeyRange.bound('customerRepairQueue:', 'customerRepairQueue:\uffff'));
        };
        const readAll = <T,>(
          name: 'outbox' | 'syncHistory' | 'mutationSnapshots' | 'optimisticOverlays' | 'syncState',
          assign: (rows: T[]) => void
        ) => {
          const request = tx.objectStore(name).getAll();
          request.onsuccess = () => { assign((request.result || []) as T[]); finishRead(); };
          request.onerror = () => {
            abortReason = request.error || new Error('SYNC_ENGINE_ARCHIVE_VERIFY_READ_FAILED:' + name);
            try { tx.abort(); } catch {}
          };
        };
        readAll<OutboxRecord>('outbox', rows => { current.outbox = rows; });
        readAll<SyncHistoryRecord>('syncHistory', rows => { current.syncHistory = rows; });
        readAll<MutationSnapshotRecord>('mutationSnapshots', rows => { current.mutationSnapshots = rows; });
        readAll<OptimisticOverlayRecord>('optimisticOverlays', rows => { current.optimisticOverlays = rows; });
        readAll<SyncStateRecord>('syncState', rows => { current.syncState = rows; });
        const range = IDBKeyRange.bound('customerRepairQueue:', 'customerRepairQueue:\uffff');
        const cursorRequest = tx.objectStore('kvStore').openCursor(range);
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (cursor) {
            const row = cursor.value as { item?: unknown };
            current.customerRepairQueue.push(row?.item);
            cursor.continue();
          } else {
            finishRead();
          }
        };
        cursorRequest.onerror = () => {
          abortReason = cursorRequest.error || new Error('SYNC_ENGINE_ARCHIVE_VERIFY_READ_FAILED:customerRepairQueue');
          try { tx.abort(); } catch {}
        };
        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        tx.onerror = () => {
          if (settled) return;
          abortReason = abortReason || tx.error || new Error('SYNC_ENGINE_CLEAR_FAILED');
        };
        tx.onabort = () => {
          if (settled) return;
          settled = true;
          reject(abortReason || tx.error || new Error('SYNC_ENGINE_CLEAR_ABORTED'));
        };
      } catch (error) {
        if (!settled) { settled = true; reject(error); }
      }
    });
    this.memoryOutbox.clear();
    this.memorySyncHistory.clear();
    this.memoryMutationSnapshots.clear();
    this.memoryOverlays.clear();
    this.getMemoryTable('customerRepairQueue').clear();
    this.memorySyncState.clear();
    for (const state of resetStates) this.memorySyncState.set(state.table, cloneForRollback(state));
    this.historyHydrationComplete = true;
  }

  async listSyncEngineRecoveryArchives(): Promise<SyncEngineRecoveryArchive[]> {
    await this.ensureHydrated();
    if (!this.db || !this.db.objectStoreNames.contains('syncEngineArchives')) return [];
    return new Promise((resolve, reject) => {
      try {
        const tx = this.db!.transaction('syncEngineArchives', 'readonly');
        const req = tx.objectStore('syncEngineArchives').getAll();
        req.onsuccess = () => resolve((req.result || []).map((item: SyncEngineRecoveryArchive) => cloneForRollback(item)));
        req.onerror = () => reject(req.error || new Error('SYNC_RECOVERY_ARCHIVE_LIST_FAILED'));
      } catch (error) { reject(error); }
    });
  }

  async list<T>(table: string): Promise<T[]> {
    await this.ensureHydrated();
    const tableMap = this.getMemoryTable(table);
    return Array.from(tableMap.values());
  }

  async clearTable(table: string): Promise<void> {
    await this.ensureHydrated();
    const tableMap = this.getMemoryTable(table);
    tableMap.clear();

    if (this.db && this.db.objectStoreNames.contains('kvStore')) {
      return new Promise<void>((resolve, reject) => {
        try {
          const tx = this.db!.transaction('kvStore', 'readwrite');
          const store = tx.objectStore('kvStore');
          const prefix = `${table}:`;
          const range = IDBKeyRange.bound(prefix, prefix + '\uffff');
          const req = store.delete(range);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
        } catch (err) {
          console.warn(`Failed to clear table ${table} from IndexedDB:`, err);
          resolve();
        }
      });
    }
  }

  async clearOperationalData(options?: {
    clearOutbox?: boolean;
    clearSyncState?: boolean;
    preservePendingMutations?: boolean;
  }): Promise<void> {
    const preservedRows: Array<{ table: string; id: ID; item: any }> = [];
    const preservedHistory: SyncHistoryRecord[] = [];
    const preservedSnapshots: MutationSnapshotRecord[] = [];
    const preservedOverlays: OptimisticOverlayRecord[] = [];

    if (options?.preservePendingMutations) {
      const protectedStatuses = new Set<OutboxRecord['status']>([
        'pending',
        'PENDING_RECONCILIATION',
        'READY',
        'syncing',
        'accepted',
        'blocked',
        'conflict',
      ]);
      for (const outbox of this.memoryOutbox.values()) {
        if (!protectedStatuses.has(outbox.status)) continue;
        if (!outbox.aggregateType || !outbox.aggregateId || outbox.aggregateType === 'COMMAND') continue;
        // Outbox aggregate types have existed in singular, plural, snake_case,
        // and camelCase forms across app versions. Canonicalize before protecting
        // local optimistic rows; otherwise a reset/reconciliation can silently
        // drop a pending order merely because its aggregateType was "order".
        const normalizedAggregateType = outbox.aggregateType
          .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
          .replace(/[\s-]+/g, '_')
          .toLowerCase();
        const tableAliases: Record<string, string> = {
          customer: 'customers', customers: 'customers',
          business_day: 'businessDays', business_days: 'businessDays', businessday: 'businessDays', businessdays: 'businessDays',
          device_type: 'deviceTypes', device_types: 'deviceTypes', devicetype: 'deviceTypes', devicetypes: 'deviceTypes',
          order: 'orders', orders: 'orders',
          order_item: 'orderItems', order_items: 'orderItems', orderitem: 'orderItems', orderitems: 'orderItems',
          financial_ledger: 'financialLedger', financialledger: 'financialLedger',
          payment: 'payments', payments: 'payments',
          payment_allocation: 'paymentAllocations', payment_allocations: 'paymentAllocations', paymentallocation: 'paymentAllocations', paymentallocations: 'paymentAllocations',
          order_number_reservation: 'orderNumberReservations', order_number_reservations: 'orderNumberReservations', ordernumberreservation: 'orderNumberReservations', ordernumberreservations: 'orderNumberReservations',
          goal: 'goals', goals: 'goals',
          goal_request: 'goalRequests', goal_requests: 'goalRequests', goalrequest: 'goalRequests', goalrequests: 'goalRequests',
          qr_token: 'qr_tokens', qr_tokens: 'qr_tokens', qrtoken: 'qr_tokens', qrtokens: 'qr_tokens',
          purchase_supplier: 'purchaseSuppliers', purchase_suppliers: 'purchaseSuppliers',
          purchase_item: 'purchaseItems', purchase_items: 'purchaseItems',
          purchase_payment_method: 'purchasePaymentMethods', purchase_payment_methods: 'purchasePaymentMethods',
          purchase_month: 'purchaseMonths', purchase_months: 'purchaseMonths',
          purchase_week: 'purchaseWeeks', purchase_weeks: 'purchaseWeeks',
          purchase_day: 'purchaseDays', purchase_days: 'purchaseDays',
          purchase_order: 'purchaseOrders', purchase_orders: 'purchaseOrders',
        };
        const localTable = tableAliases[normalizedAggregateType] || outbox.aggregateType;
        const tableMap = this.memoryFallback.get(localTable);
        const row = tableMap?.get(outbox.aggregateId);
        if (row !== undefined) {
          preservedRows.push({
            table: localTable,
            id: outbox.aggregateId,
            item: cloneForRollback(row),
          });
        }
        const history = this.memorySyncHistory.get(outbox.commandId);
        if (history) preservedHistory.push(cloneForRollback(history));
        const snapshot = this.memoryMutationSnapshots.get(outbox.commandId);
        if (snapshot) preservedSnapshots.push(cloneForRollback(snapshot));
        for (const overlay of this.memoryOverlays.values()) {
          if (overlay.commandId === outbox.commandId || overlay.commandId.startsWith(`${outbox.commandId}:`)) {
            preservedOverlays.push(cloneForRollback(overlay));
          }
        }
      }
    }

    const operationalTables = [
      'customers',
      'customerRepairQueue',
      'deviceTypes',
      'businessDays',
      'orders',
      'orderItems',
      'financialLedger',
      'payments',
      'paymentAllocations',
      'goals',
      'goalRequests',
      'qrTokens',
      'qr_tokens',
      'orderNumberReservations',
      'changeLog',
      'deletedDeviceTypeMarkers',
      'systemSettings','system_settings'
      // The personal purchase book is deliberately not operational order data;
      // preserve it across the app's operational-data reset flow.
    ];

    for (const table of operationalTables) {
      await this.clearTable(table);
    }

    // Also clear sync history when performing an operational clear
    this.memorySyncHistory.clear();
    this.memoryMutationSnapshots.clear();
    this.memoryOverlays.clear();

    const storesToClear = ['syncHistory', 'mutationSnapshots', 'optimisticOverlays'];
    if (options?.clearOutbox) {
      this.memoryOutbox.clear();
      storesToClear.push('outbox');
    }
    if (options?.clearSyncState) {
      this.memorySyncState.clear();
      storesToClear.push('syncState');
    }

    if (this.db) {
      try {
        const availableStores = storesToClear.filter(s => this.db!.objectStoreNames.contains(s));
        if (availableStores.length > 0) {
          const tx = this.db.transaction(availableStores, 'readwrite');
          for (const s of availableStores) {
            tx.objectStore(s).clear();
          }
        }
      } catch {}
    }

    // A generation reset is a remote read-model reset, not permission to erase
    // unsynced local work. Restore every protected aggregate after the reset and
    // restore its sync metadata so the outbox can continue normally.
    if (options?.preservePendingMutations) {
      for (const row of preservedRows) {
        await this.set(row.table, row.id, row.item);
      }
      for (const history of preservedHistory) {
        await this.saveHistory(history);
      }
      for (const snapshot of preservedSnapshots) {
        await this.saveMutationSnapshot(snapshot);
      }
      for (const overlay of preservedOverlays) {
        await this.saveOverlay(overlay);
      }
    }
  }

  async clearOperationalTables(options?: { clearOutbox?: boolean; clearSyncState?: boolean }): Promise<void> {
    return this.clearOperationalData(options);
  }

  // Support test fault injection hook
  private writeHookForTesting: ((table: string, id: ID, item: unknown) => void) | null = null;

  __setWriteHookForTesting(hook: ((table: string, id: ID, item: unknown) => void) | null): void {
    this.writeHookForTesting = hook;
  }

  async runTransaction<T = void>(
    stores: LocalDbObjectStoreName[],
    mode: IDBTransactionMode,
    work: (tx: IDBTransaction) => T
  ): Promise<T> {
    await this.ensureHydrated();
    if (this.isBrowser && !this.db) {
      throw new Error('LOCAL_DB_PERSISTENCE_UNAVAILABLE: refusing an in-memory-only transaction in browser mode');
    }

    // Snapshot only the in-memory stores this transaction can mutate. Sync-state
    // transitions commonly touch only Outbox + history; cloning every cached
    // customer/order/ledger row for those writes made each queue update O(total
    // local database size), which became increasingly expensive as the offline
    // dataset grew. Domain-table writes are routed through kvStore (or an
    // explicitly named fallback table in memory-only tests), so retain the
    // complete fallback snapshot only for those transactions.
    const internalStores = new Set([
      'outbox', 'syncHistory', 'syncState', 'mutationSnapshots',
      'optimisticOverlays', 'backupSnapshots', 'syncEngineArchives',
    ]);
    const snapshotsFallback = stores.includes('kvStore') || stores.some(store => !internalStores.has(store));
    const snapshotFallback = new Map<string, Map<ID, any>>();
    if (snapshotsFallback) {
      for (const [table, map] of this.memoryFallback.entries()) {
        snapshotFallback.set(table, cloneForRollback(new Map(map)));
      }
    }

    const snapshotOutbox = stores.includes('outbox')
      ? cloneForRollback(new Map(this.memoryOutbox))
      : null;
    const snapshotSyncState = stores.includes('syncState')
      ? cloneForRollback(new Map(this.memorySyncState))
      : null;
    const snapshotSyncHistory = stores.includes('syncHistory')
      ? cloneForRollback(new Map(this.memorySyncHistory))
      : null;
    const snapshotMutationSnapshots = stores.includes('mutationSnapshots')
      ? cloneForRollback(new Map(this.memoryMutationSnapshots))
      : null;
    const snapshotOverlays = stores.includes('optimisticOverlays')
      ? cloneForRollback(new Map(this.memoryOverlays))
      : null;

    const rollbackMemory = () => {
      if (snapshotsFallback) {
        this.memoryFallback = new Map();
        for (const [table, map] of snapshotFallback.entries()) {
          this.memoryFallback.set(table, new Map(map));
        }
      }
      if (snapshotOutbox) this.memoryOutbox = cloneForRollback(new Map(snapshotOutbox));
      if (snapshotSyncState) this.memorySyncState = cloneForRollback(new Map(snapshotSyncState));
      if (snapshotSyncHistory) this.memorySyncHistory = cloneForRollback(new Map(snapshotSyncHistory));
      if (snapshotMutationSnapshots) this.memoryMutationSnapshots = cloneForRollback(new Map(snapshotMutationSnapshots));
      if (snapshotOverlays) this.memoryOverlays = cloneForRollback(new Map(snapshotOverlays));
    };

    // Memory fallback transaction emulates the IndexedDB completion/abort events
    // used by remote delta application to notify pages and roll back in-memory maps.
    const memoryListeners = new Map<string, Array<{ listener: (event: any) => void; once: boolean }>>();
    const dispatchMemoryEvent = (type: string) => {
      const listeners = memoryListeners.get(type) || [];
      for (const entry of [...listeners]) {
        try { entry.listener({ type, target: mockTx }); } catch (error) { console.warn('Memory transaction listener failed:', error); }
        if (entry.once) {
          const remaining = (memoryListeners.get(type) || []).filter(item => item !== entry);
          memoryListeners.set(type, remaining);
        }
      }
    };
    const mockTx = {
      db: { objectStoreNames: { contains: () => false } },
      objectStore: (_name: string) => ({
        put: () => {},
        get: () => {},
        delete: () => {},
        clear: () => {},
      }),
      addEventListener: (type: string, listener: (event: any) => void, options?: boolean | AddEventListenerOptions) => {
        const entries = memoryListeners.get(type) || [];
        entries.push({ listener, once: typeof options === 'object' && options !== null && options.once === true });
        memoryListeners.set(type, entries);
      },
      abort: () => {
        rollbackMemory();
        dispatchMemoryEvent('abort');
        throw new Error('IndexedDB transaction aborted');
      },
    } as unknown as IDBTransaction;

    const runMemoryTransaction = (): Promise<T> => {
      try {
        const result = work(mockTx);
        if (result && typeof (result as any).then === 'function') {
          Promise.resolve(result).catch(() => undefined).finally(rollbackMemory);
          throw new Error('LOCAL_DB_ASYNC_TRANSACTION_CALLBACK_UNSUPPORTED');
        }
        dispatchMemoryEvent('complete');
        return Promise.resolve(result as T);
      } catch (err) {
        rollbackMemory();
        dispatchMemoryEvent('abort');
        throw err;
      }
    };

    if (!this.db) return runMemoryTransaction();

    const missingStores = stores.filter((store) => !this.db!.objectStoreNames.contains(store));
    if (missingStores.length > 0) throw new Error('LOCAL_DB_REQUIRED_STORE_MISSING: ' + missingStores.join(','));
    const availableStores = stores;

    return new Promise<T>((resolve, reject) => {
      let tx: IDBTransaction | undefined;
      try {
        tx = this.db!.transaction(availableStores, mode);
        let resultVal: T;

        tx.oncomplete = () => {
          resolve(resultVal);
        };
        tx.onerror = () => {
          rollbackMemory();
          reject(tx?.error || new Error('IndexedDB transaction error'));
        };
        tx.onabort = () => {
          rollbackMemory();
          reject(new Error('IndexedDB transaction aborted'));
        };

        const result = work(tx);
        if (result && typeof (result as any).then === 'function') {
          Promise.resolve(result).catch(() => undefined).finally(rollbackMemory);
          rollbackMemory();
          try { tx.abort(); } catch {}
          reject(new Error('LOCAL_DB_ASYNC_TRANSACTION_CALLBACK_UNSUPPORTED'));
          return;
        }
        resultVal = result as T;
      } catch (err) {
        rollbackMemory();
        if (tx) {
          try {
            tx.abort();
          } catch {}
        }
        reject(err);
      }
    });
  }

  async saveMutationSnapshot(record: MutationSnapshotRecord): Promise<void> {
    await this.runTransaction(['mutationSnapshots'], 'readwrite', (tx) => this.saveMutationSnapshotWithTx(tx, record));
  }

  saveMutationSnapshotWithTx(tx: IDBTransaction, record: MutationSnapshotRecord): void {
    this.memoryMutationSnapshots.set(record.commandId, cloneForRollback(record));
    if (tx?.objectStore) tx.objectStore('mutationSnapshots').put(record);
  }

  async listMutationSnapshots(): Promise<MutationSnapshotRecord[]> {
    await this.ensureHydrated();
    return Array.from(this.memoryMutationSnapshots.values()).map(cloneForRollback);
  }

  async getMutationSnapshot(commandId: ID): Promise<MutationSnapshotRecord | null> {
    await this.ensureHydrated();
    if (this.memoryMutationSnapshots.has(commandId)) {
      return this.memoryMutationSnapshots.get(commandId)!;
    }
    if (this.db && this.db.objectStoreNames.contains('mutationSnapshots')) {
      return new Promise((resolve) => {
        try {
          const tx = this.db!.transaction('mutationSnapshots', 'readonly');
          const req = tx.objectStore('mutationSnapshots').get(commandId);
          req.onsuccess = () => resolve((req.result as MutationSnapshotRecord) || null);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    }
    return null;
  }

  getMutationSnapshotSync(commandId: ID): MutationSnapshotRecord | null {
    return this.memoryMutationSnapshots.get(commandId) || null;
  }

  async deleteMutationSnapshot(commandId: ID): Promise<void> {
    await this.runTransaction(['mutationSnapshots'], 'readwrite', (tx) => this.deleteMutationSnapshotWithTx(tx, commandId));
  }

  deleteMutationSnapshotWithTx(tx: IDBTransaction, commandId: ID): void {
    this.memoryMutationSnapshots.delete(commandId);
    if (tx?.objectStore) tx.objectStore('mutationSnapshots').delete(commandId);
  }

  rollbackMutationSnapshotWithTx(tx: IDBTransaction, commandId: ID): void {
    const snapshot = this.memoryMutationSnapshots.get(commandId);
    if (!snapshot) return;
    for (const record of (snapshot.records || [])) {
      const table = this.getMemoryTable(record.table);
      const current = table.get(record.id);
      const currentVersion = Number((current as any)?.version ?? -1);
      const snapshotVersion = Number((record.data as any)?.version ?? -1);
      // Never overwrite a newer authoritative delta with an old optimistic snapshot.
      if (current && currentVersion > snapshotVersion) continue;
      if (record.existed) {
        table.set(record.id, cloneForRollback(record.data));
        tx.objectStore('kvStore').put({ key: `${record.table}:${record.id}`, table: record.table, id: record.id, item: cloneForRollback(record.data) }, `${record.table}:${record.id}`);
      } else {
        table.delete(record.id);
        tx.objectStore('kvStore').delete(`${record.table}:${record.id}`);
      }
    }
    this.memoryMutationSnapshots.delete(commandId);
    tx.objectStore('mutationSnapshots').delete(commandId);
  }

  async saveOutbox(record: OutboxRecord): Promise<void> {
    await this.runTransaction(['outbox'], 'readwrite', (tx) => this.saveOutboxWithTx(tx, record));
  }

  /**
   * Remove only commands proven accepted by the server after their final pull.
   * Callers must also verify that no mutation snapshots or overlays remain.
   */
  async deleteVerifiedAcceptedOutbox(commandIds: ID[]): Promise<void> {
    await this.ensureHydrated();
    const uniqueIds = Array.from(new Set(commandIds.filter(Boolean)));
    if (uniqueIds.length === 0) return;
    for (const commandId of uniqueIds) {
      const item = this.memoryOutbox.get(commandId);
      if (!item || item.status !== 'accepted' || !item.serverProcessedAt) {
        throw new Error('OUTBOX_COMMAND_NOT_VERIFIED_ACCEPTED');
      }
    }

    if (this.db && this.db.objectStoreNames.contains('outbox')) {
      await new Promise<void>((resolve, reject) => {
        try {
          const tx = this.db!.transaction('outbox', 'readwrite');
          const store = tx.objectStore('outbox');
          for (const commandId of uniqueIds) store.delete(commandId);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('VERIFIED_OUTBOX_CLEANUP_FAILED'));
          tx.onabort = () => reject(tx.error || new Error('VERIFIED_OUTBOX_CLEANUP_ABORTED'));
        } catch (error) {
          reject(error);
        }
      });
    }
    for (const commandId of uniqueIds) this.memoryOutbox.delete(commandId);
  }

  async deleteOutbox(commandId: ID): Promise<void> {
    await this.ensureHydrated();
    this.memoryOutbox.delete(commandId);
    if (this.db && this.db.objectStoreNames.contains('outbox')) {
      try {
        const tx = this.db.transaction('outbox', 'readwrite');
        const store = tx.objectStore('outbox');
        store.delete(commandId);
      } catch (err) {
        console.warn('Failed to delete outbox record from IndexedDB:', err);
      }
    }
  }

  saveOutboxWithTx(tx: IDBTransaction, record: OutboxRecord): void {
    this.memoryOutbox.set(record.commandId, record);
    if (tx && typeof tx.objectStore === 'function') {
      try {
        const store = tx.objectStore('outbox');
        store.put(record);
      } catch (err) {
        console.warn('Failed to persist outbox to transaction:', err);
        throw err;
      }
    }
  }

  setWithTx<T>(tx: IDBTransaction | undefined | null, table: string, id: ID, item: T): void {
    if (this.writeHookForTesting) {
      this.writeHookForTesting(table, id, item);
    }
    const tableMap = this.getMemoryTable(table);
    tableMap.set(id, item);
    if (tx && typeof tx.objectStore === 'function') {
      try {
        const store = tx.objectStore('kvStore');
        if (store && typeof store.put === 'function') {
          store.put({ key: `${table}:${id}`, table, id, item }, `${table}:${id}`);
        }
      } catch (err) {
        console.error(`Failed to persist kv to transaction for ${table}:${id}. Error: ${err}`);
        throw err;
      }
    }
  }

  setSyncStateWithTx(tx: IDBTransaction, record: SyncStateRecord): void {
    this.memorySyncState.set(record.table, record);
    if (tx && typeof tx.objectStore === 'function') {
      try {
        const store = tx.objectStore('syncState');
        if (store && typeof store.put === 'function') {
          store.put(record);
        }
      } catch (err) {
        console.warn('Failed to persist syncState to transaction:', err);
        throw err;
      }
    }
  }

  clearOutboxWithTx(tx: IDBTransaction): void {
    this.memoryOutbox.clear();
    if (tx && typeof tx.objectStore === 'function') {
      try {
        const store = tx.objectStore('outbox');
        if (store && typeof store.clear === 'function') store.clear();
      } catch (err) {
        console.warn('Failed to clear outbox in transaction:', err);
        throw err;
      }
    }
  }

  clearOperationalTablesWithTx(tx: IDBTransaction): void {
    const operationalTables = [
      'customers',
      'customerRepairQueue',
      'businessDays',
      'orders',
      'orderItems',
      'financialLedger',
      'payments',
      'paymentAllocations',
      'deviceTypes',
      'qr_tokens',
      'qrTokens',
      'deletedDeviceTypeMarkers',
      'orderNumberReservations',
      'changeLog',
      'goals',
      'goalRequests',
      'systemSettings',
      'purchaseSuppliers','purchaseItems','purchasePaymentMethods','purchaseMonths','purchaseWeeks','purchaseDays','purchaseOrders',
    ];

    for (const table of operationalTables) {
      const tableMap = this.memoryFallback.get(table);
      if (tableMap) {
        tableMap.clear();
      }
    }

    // syncHistory and mutation snapshots are cleared to ensure a clean slate for the new generation
    this.memorySyncHistory.clear();
    this.memoryMutationSnapshots.clear();
    this.memoryOverlays.clear();

    if (tx && typeof tx.objectStore === 'function') {
      try {
        const storesToCheck = ['kvStore', 'syncHistory', 'mutationSnapshots', 'optimisticOverlays'];
        for (const storeName of storesToCheck) {
          try {
            const hasStore = tx.db.objectStoreNames.contains(storeName);
            if (hasStore) {
              const store = tx.objectStore(storeName);
              if (store && typeof store.clear === 'function') {
                store.clear();
              }
            }
          } catch {}
        }
      } catch (err) {
        console.warn('Failed to clear operational stores in transaction:', err);
        throw err;
      }
    }
  }

  removeWithTx(tx: IDBTransaction, table: string, id: ID): void {
    const tableMap = this.getMemoryTable(table);
    tableMap.delete(id);
    if (tx && typeof tx.objectStore === 'function') {
      try {
        const store = tx.objectStore('kvStore');
        store.delete(`${table}:${id}`);
      } catch (err) {
        console.warn('Failed to delete kv from transaction:', err);
        throw err;
      }
    }
  }

  async getOutbox(commandId: ID): Promise<OutboxRecord | null> {
    await this.ensureHydrated();
    const mem = this.memoryOutbox.get(commandId);
    if (mem) return mem;
    if (this.db && this.db.objectStoreNames.contains('outbox')) {
      return new Promise((resolve) => {
        try {
          const tx = this.db!.transaction('outbox', 'readonly');
          const store = tx.objectStore('outbox');
          const req = store.get(commandId);
          req.onsuccess = () => {
            if (req.result) {
              this.memoryOutbox.set(commandId, req.result);
              resolve(req.result as OutboxRecord);
            } else {
              resolve(null);
            }
          };
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    }
    return null;
  }

  async listOutbox(): Promise<OutboxRecord[]> {
    await this.ensureHydrated();
    return Array.from(this.memoryOutbox.values());
  }

  listOutboxSync(): OutboxRecord[] {
    return Array.from(this.memoryOutbox.values());
  }

  /**
   * Generate a monotonic per-device outbox timestamp. ISO timestamps have
   * millisecond precision, so Date.now() alone can assign equal timestamps to
   * consecutive commands and erase their causal order after a reload.
   */
  getNextOutboxTimestamp(): string {
    let latestTimestamp = 0;
    for (const record of this.memoryOutbox.values()) {
      const parsed = Date.parse(record.createdAt || '');
      if (Number.isFinite(parsed)) latestTimestamp = Math.max(latestTimestamp, parsed);
    }
    return new Date(Math.max(Date.now(), latestTimestamp + 1)).toISOString();
  }

  getHistorySync(historyId: ID): SyncHistoryRecord | null {
    return this.memorySyncHistory.get(historyId) || null;
  }

  async getSyncState(table: string): Promise<SyncStateRecord | null> {
    await this.ensureHydrated();
    const mem = this.memorySyncState.get(table);
    if (mem) return mem;
    if (this.db && this.db.objectStoreNames.contains('syncState')) {
      const res = await new Promise<SyncStateRecord | null>((resolve) => {
        try {
          const tx = this.db!.transaction('syncState', 'readonly');
          const store = tx.objectStore('syncState');
          const req = store.get(table);
          req.onsuccess = () => {
            if (req.result) {
              this.memorySyncState.set(table, req.result);
              resolve(req.result as SyncStateRecord);
            } else {
              resolve(null);
            }
          };
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
      if (res) return res;
    }
    if (table === 'global') {
      const defaultReconcileState: SyncStateRecord = {
        table: 'global',
        lastAppliedChangeSequence: 0,
        lastPulledAt: '',
        resetGeneration: -1,
        status: 'RECONCILIATION_REQUIRED',
        reconciliationRequired: true,
      };
      this.memorySyncState.set('global', defaultReconcileState);
      return defaultReconcileState;
    }
    return null;
  }

  getSyncStateSync(table: string): SyncStateRecord | null {
    const mem = this.memorySyncState.get(table);
    if (mem) return mem;
    if (table === 'global') {
      const defaultReconcileState: SyncStateRecord = {
        table: 'global',
        lastAppliedChangeSequence: 0,
        lastPulledAt: '',
        resetGeneration: -1,
        status: 'RECONCILIATION_REQUIRED',
        reconciliationRequired: true,
      };
      this.memorySyncState.set('global', defaultReconcileState);
      return defaultReconcileState;
    }
    return null;
  }

  async setSyncState(record: SyncStateRecord): Promise<void> {
    await this.runTransaction(['syncState'], 'readwrite', (tx) => this.setSyncStateWithTx(tx, record));
  }
  saveHistoryWithTx(tx: IDBTransaction, record: SyncHistoryRecord): void {
    this.memorySyncHistory.set(record.historyId, record);
    if (record.commandId) {
      this.memorySyncHistory.set(record.commandId, record);
    }
    if (record.entityId) {
      this.memorySyncHistory.set(record.entityId, record);
    }
    if (tx && typeof tx.objectStore === 'function') {
      try {
        const store = tx.objectStore('syncHistory');
        store.put(record);
      } catch (err) {
        console.warn('Failed to persist syncHistory to transaction:', err);
        throw err;
      }
    }
  }

  async saveHistory(record: SyncHistoryRecord): Promise<void> {
    await this.runTransaction(['syncHistory'], 'readwrite', (tx) => this.saveHistoryWithTx(tx, record));
  }

  async getHistory(historyId: ID): Promise<SyncHistoryRecord | null> {
    await this.ensureHydrated();
    const mem = this.memorySyncHistory.get(historyId);
    if (mem) return mem;
    if (this.db && this.db.objectStoreNames.contains('syncHistory')) {
      return new Promise((resolve) => {
        try {
          const tx = this.db!.transaction('syncHistory', 'readonly');
          const store = tx.objectStore('syncHistory');
          const req = store.get(historyId);
          req.onsuccess = () => {
            if (req.result) {
              const res = req.result as SyncHistoryRecord;
              this.memorySyncHistory.set(historyId, res);
              if (res.commandId) this.memorySyncHistory.set(res.commandId, res);
              if (res.entityId) this.memorySyncHistory.set(res.entityId, res);
              resolve(res);
            } else {
              resolve(null);
            }
          };
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    }
    return null;
  }

  async getHistoryByCommandId(commandId: ID): Promise<SyncHistoryRecord | null> {
    // Hydration indexes every history row by historyId, commandId, and entityId.
    // Resolve directly from that in-memory index instead of scanning all rows.
    await this.ensureHydrated();
    const indexed = this.memorySyncHistory.get(commandId);
    if (indexed) return indexed;

    const byId = await this.getHistory(commandId);
    if (byId) return byId;

    // Retain the legacy full-store fallback only if IndexedDB history hydration
    // did not complete; a complete pass proves that a missing indexed key is absent.
    if (!this.historyHydrationComplete) {
      const all = await this.listHistory();
      return all.find((h) =>
        h.commandId === commandId || h.entityId === commandId || h.historyId === commandId
      ) || null;
    }
    return null;
  }

  async listHistory(): Promise<SyncHistoryRecord[]> {
    await this.ensureHydrated();
    if (this.memorySyncHistory.size > 0 || !this.db) {
      // Deduplicate in memory map (since we might key by historyId and commandId)
      const unique = new Map<ID, SyncHistoryRecord>();
      for (const h of this.memorySyncHistory.values()) {
        unique.set(h.historyId || h.commandId, h);
      }
      return Array.from(unique.values());
    }
    if (this.db && this.db.objectStoreNames.contains('syncHistory')) {
      return new Promise((resolve) => {
        try {
          const tx = this.db!.transaction('syncHistory', 'readonly');
          const store = tx.objectStore('syncHistory');
          const req = store.getAll();
          req.onsuccess = () => {
            const list = (req.result || []) as SyncHistoryRecord[];
            for (const item of list) {
              if (item.historyId) this.memorySyncHistory.set(item.historyId, item);
              if (item.commandId) this.memorySyncHistory.set(item.commandId, item);
            }
            resolve(list);
          };
          req.onerror = () => resolve([]);
        } catch {
          resolve([]);
        }
      });
    }
    return [];
  }

  async clearSyncHistory(): Promise<void> {
    await this.ensureHydrated();
    if (this.db && this.db.objectStoreNames.contains('syncHistory')) {
      await new Promise<void>((resolve, reject) => {
        try {
          const tx = this.db!.transaction('syncHistory', 'readwrite');
          tx.objectStore('syncHistory').clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('SYNC_HISTORY_CLEAR_FAILED'));
          tx.onabort = () => reject(tx.error || new Error('SYNC_HISTORY_CLEAR_ABORTED'));
        } catch (error) {
          reject(error);
        }
      });
    }
    this.memorySyncHistory.clear();
    this.historyHydrationComplete = true;
  }

  async setLocalResetMarker(completed: boolean): Promise<void> {
    if (completed) {
      await this.set('systemMetadata', 'local_reset_completed', {
        key: 'local_reset_completed',
        completed: true,
        timestamp: new Date().toISOString(),
      });
    } else {
      await this.remove('systemMetadata', 'local_reset_completed');
    }
  }

  async isLocalResetCompleted(): Promise<boolean> {
    const record = await this.get<{ completed?: boolean }>('systemMetadata', 'local_reset_completed');
    return Boolean(record && record.completed === true);
  }

  async clearLocalResetMarker(): Promise<void> {
    await this.remove('systemMetadata', 'local_reset_completed');
  }

  async setInitialHydrationCompleted(completed: boolean): Promise<void> {
    if (completed) {
      await this.set('systemMetadata', 'initial_hydration_completed', {
        key: 'initial_hydration_completed',
        completed: true,
        timestamp: new Date().toISOString(),
      });
    } else {
      await this.remove('systemMetadata', 'initial_hydration_completed');
    }
  }

  async isInitialHydrationCompleted(): Promise<boolean> {
    const record = await this.get<{ completed?: boolean }>('systemMetadata', 'initial_hydration_completed');
    return Boolean(record && record.completed === true);
  }

  async saveSnapshot(record: BackupSnapshotRecord): Promise<void> {
    await this.ensureHydrated();
    this.memorySnapshots.set(record.snapshotId, record);
    if (this.db && this.db.objectStoreNames.contains('backupSnapshots')) {
      try {
        const tx = this.db.transaction('backupSnapshots', 'readwrite');
        const store = tx.objectStore('backupSnapshots');
        store.put(record);
      } catch (err) {
        console.warn('Failed to persist snapshot to IndexedDB:', err);
      }
    }
  }

  async getSnapshot(snapshotId: ID): Promise<BackupSnapshotRecord | null> {
    await this.ensureHydrated();
    const mem = this.memorySnapshots.get(snapshotId);
    if (mem) return mem;
    if (this.db && this.db.objectStoreNames.contains('backupSnapshots')) {
      return new Promise((resolve) => {
        try {
          const tx = this.db!.transaction('backupSnapshots', 'readonly');
          const store = tx.objectStore('backupSnapshots');
          const req = store.get(snapshotId);
          req.onsuccess = () => {
            if (req.result) {
              const res = req.result as BackupSnapshotRecord;
              this.memorySnapshots.set(snapshotId, res);
              resolve(res);
            } else {
              resolve(null);
            }
          };
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    }
    return null;
  }

  async listSnapshots(): Promise<BackupSnapshotRecord[]> {
    await this.ensureHydrated();
    let list: BackupSnapshotRecord[] = [];
    if (this.memorySnapshots.size > 0 || !this.db) {
      list = Array.from(this.memorySnapshots.values());
    } else if (this.db && this.db.objectStoreNames.contains('backupSnapshots')) {
      list = await new Promise((resolve) => {
        try {
          const tx = this.db!.transaction('backupSnapshots', 'readonly');
          const store = tx.objectStore('backupSnapshots');
          const req = store.getAll();
          req.onsuccess = () => {
            const result = (req.result || []) as BackupSnapshotRecord[];
            for (const item of result) {
              this.memorySnapshots.set(item.snapshotId, item);
            }
            resolve(result);
          };
          req.onerror = () => resolve([]);
        } catch {
          resolve([]);
        }
      });
    }

    return list.sort((a, b) => {
      const timeA = new Date(a.createdAt || 0).getTime();
      const timeB = new Date(b.createdAt || 0).getTime();
      if (timeB !== timeA) return timeB - timeA;
      return String(a?.snapshotId || '').localeCompare(String(b?.snapshotId || ''));
    });
  }

  async deleteSnapshot(snapshotId: ID): Promise<boolean> {
    const existed = this.memorySnapshots.delete(snapshotId);
    let idbExisted = false;
    if (this.db && this.db.objectStoreNames.contains('backupSnapshots')) {
      idbExisted = await new Promise((resolve) => {
        try {
          const tx = this.db!.transaction('backupSnapshots', 'readwrite');
          const store = tx.objectStore('backupSnapshots');
          store.delete(snapshotId);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch {
          resolve(false);
        }
      });
    }
    return existed || idbExisted;
  }

  /**
   * Records that a device type was intentionally hard deleted by the user.
   * Preserved in kvStore across Local Reset and hydration cycles so default devices are never resurrected.
   */
  async recordIntentionalDeviceTypeDeletion(id: ID): Promise<void> {
    await this.set('deletedDeviceTypeMarkers', id, { id, deletedAt: new Date().toISOString() });
  }

  async recordIntentionalDeviceTypeDeletionWithTx(tx: IDBTransaction, id: ID): Promise<void> {
    await this.setWithTx(tx, 'deletedDeviceTypeMarkers', id, { id, deletedAt: new Date().toISOString() });
  }

  async listIntentionalDeviceTypeDeletions(): Promise<{ id: string; deletedAt: string }[]> {
    return this.list<{ id: string; deletedAt: string }>('deletedDeviceTypeMarkers');
  }

  async isDeviceTypeIntentionallyDeleted(id: ID): Promise<boolean> {
    const marker = await this.get<{ id: string; deletedAt: string }>('deletedDeviceTypeMarkers', id);
    return Boolean(marker && marker.id);
  }

  async clear(options?: { preserveSnapshots?: boolean }): Promise<void> {
    this.memoryFallback.clear();
    this.memoryOutbox.clear();
    this.memorySyncState.clear();
    this.memorySyncHistory.clear();
    this.memoryMutationSnapshots.clear();
    this.memoryOverlays.clear();
    if (!options?.preserveSnapshots) {
      this.memorySnapshots.clear();
    }
    if (this.db) {
      try {
        const storeNames = ['kvStore', 'outbox', 'syncState', 'syncHistory', 'mutationSnapshots', 'optimisticOverlays'].filter((s) =>
          this.db!.objectStoreNames.contains(s)
        );
        if (!options?.preserveSnapshots && this.db!.objectStoreNames.contains('backupSnapshots')) {
          storeNames.push('backupSnapshots');
        }
        if (storeNames.length > 0) {
          return new Promise<void>((resolve, reject) => {
            const tx = this.db!.transaction(storeNames, 'readwrite');
            for (const storeName of storeNames) {
              tx.objectStore(storeName).clear();
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(new Error('Transaction aborted'));
          });
        }
      } catch (err) {
        console.warn('Failed to clear IndexedDB stores:', err);
      }
    }
  }


  async removeMutationSnapshot(commandId: ID): Promise<void> {
    await this.ensureHydrated();
    this.memoryMutationSnapshots.delete(commandId);
    if (this.db && this.db.objectStoreNames.contains('mutationSnapshots')) {
      try {
        const tx = this.db.transaction('mutationSnapshots', 'readwrite');
        tx.objectStore('mutationSnapshots').delete(commandId);
      } catch (err) {
        console.warn('Failed to remove mutation snapshot:', err);
      }
    }
  }

  async hasActiveMutationForEntity(mutationKey: string): Promise<boolean> {
    await this.ensureHydrated();
    for (const snap of this.memoryMutationSnapshots.values()) {
      if (snap.mutationKey === mutationKey) return true;
    }
    return false;
  }

  async atomicRollback(commandId: ID): Promise<boolean> {
    await this.ensureHydrated();
    const snapshot = await this.getMutationSnapshot(commandId);
    if (!snapshot) return false;

    if (this.db && this.db.objectStoreNames.contains('kvStore') && this.db.objectStoreNames.contains('mutationSnapshots')) {
      return new Promise<boolean>((resolve) => {
        try {
          const tx = this.db!.transaction(['kvStore', 'mutationSnapshots'], 'readwrite');
          const kvStore = tx.objectStore('kvStore');
          const snapStore = tx.objectStore('mutationSnapshots');

          for (const item of (snapshot.items || [])) {
            const kvKey = `${item.table}:${item.id}`;
            if (item.existed && item.previousRecord) {
              kvStore.put({ key: kvKey, table: item.table, id: item.id, item: item.previousRecord }, kvKey);
            } else if (!item.existed) {
              kvStore.delete(kvKey);
            }
          }
          snapStore.delete(commandId);

          tx.oncomplete = () => {
            for (const item of (snapshot.items || [])) {
              const tableMap = this.getMemoryTable(item.table);
              if (item.existed && item.previousRecord) {
                tableMap.set(item.id, item.previousRecord);
              } else if (!item.existed) {
                tableMap.delete(item.id);
              }
            }
            this.memoryMutationSnapshots.delete(commandId);
            resolve(true);
          };
          tx.onerror = () => resolve(false);
          tx.onabort = () => resolve(false);
        } catch {
          resolve(false);
        }
      });
    } else {
      // Memory fallback atomic execution
      try {
        for (const item of (snapshot.items || [])) {
          const tableMap = this.getMemoryTable(item.table);
          if (item.existed && item.previousRecord) {
            tableMap.set(item.id, item.previousRecord);
          } else if (!item.existed) {
            tableMap.delete(item.id);
          }
        }
        this.memoryMutationSnapshots.delete(commandId);
        return true;
      } catch (err) {
        console.warn('Atomic rollback failed:', err);
        return false;
      }
    }
  }

  async saveOverlay(record: OptimisticOverlayRecord): Promise<void> {
    await this.runTransaction(['optimisticOverlays'], 'readwrite', (tx) => this.saveOverlayWithTx(tx, record));
  }

  saveOverlayWithTx(tx: IDBTransaction, record: OptimisticOverlayRecord): void {
    this.memoryOverlays.set(record.commandId, record);
    this.overlaySequence = Math.max(this.overlaySequence, Number(record.sequence) || 0);
    if (tx?.objectStore) {
      try {
        tx.objectStore('optimisticOverlays').put(record);
      } catch (err) {
        console.warn('Failed to persist optimistic overlay in transaction:', err);
        throw err;
      }
    }
  }

  async getOverlay(commandId: ID): Promise<OptimisticOverlayRecord | null> {
    await this.ensureHydrated();
    const mem = this.memoryOverlays.get(commandId);
    if (mem) return mem;
    if (this.db && this.db.objectStoreNames.contains('optimisticOverlays')) {
      return new Promise((resolve) => {
        try {
          const tx = this.db!.transaction('optimisticOverlays', 'readonly');
          const store = tx.objectStore('optimisticOverlays');
          const req = store.get(commandId);
          req.onsuccess = () => {
            if (req.result) {
              this.memoryOverlays.set(commandId, req.result);
              this.overlaySequence = Math.max(this.overlaySequence, Number((req.result as OptimisticOverlayRecord).sequence) || 0);
              resolve(req.result as OptimisticOverlayRecord);
            } else {
              resolve(null);
            }
          };
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    }
    return null;
  }

  async listOverlays(): Promise<OptimisticOverlayRecord[]> {
    await this.ensureHydrated();
    return Array.from(this.memoryOverlays.values());
  }

  listOverlaysSync(): OptimisticOverlayRecord[] {
    return Array.from(this.memoryOverlays.values());
  }

  async getNextSequence(): Promise<number> {
    await this.ensureHydrated();
    this.overlaySequence += 1;
    return this.overlaySequence;
  }

  removeOverlaysForCommandWithTx(tx: IDBTransaction | null, commandId: ID): void {
    const idsToRemove: ID[] = [];
    for (const id of this.memoryOverlays.keys()) {
      if (id === commandId || id.startsWith(`${commandId}:`)) {
        idsToRemove.push(id);
      }
    }
    for (const id of idsToRemove) {
      this.memoryOverlays.delete(id);
    }

    if (tx && tx.db.objectStoreNames.contains('optimisticOverlays')) {
      try {
        const store = tx.objectStore('optimisticOverlays');
        for (const id of idsToRemove) {
          store.delete(id);
        }
      } catch (err) {
        console.warn('Failed to remove optimistic overlays in TX:', err);
      }
    }
  }

  async removeOverlaysForCommand(commandId: ID): Promise<void> {
    await this.runTransaction(['optimisticOverlays'], 'readwrite', (tx) => this.removeOverlaysForCommandWithTx(tx, commandId));
  }

  async removeOverlay(commandId: ID): Promise<void> {
    await this.removeOverlaysForCommand(commandId);
  }

  async getEffectiveState(entityType: string, entityId: ID): Promise<any | null> {
    await this.ensureHydrated();
    const base = await this.get(entityType, entityId);
    const allOverlays = await this.listOverlays();
    const activeOverlays = allOverlays
      .filter(o => o.entityType === entityType && o.entityId === entityId && o.status === 'PENDING')
      .sort((a, b) => {
        if (a.sequence !== b.sequence) return a.sequence - b.sequence;
        return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      });

    if (!base && activeOverlays.length === 0) return null;

    let effective: any = base ? JSON.parse(JSON.stringify(base)) : null;

    for (const overlay of activeOverlays) {
      if (overlay.operation === 'DELETE') {
        return null;
      }
      if (overlay.operation === 'CREATE') {
        effective = { id: entityId, ...(overlay.entityPayload || overlay.patch || {}) };
      } else if (overlay.operation === 'PATCH') {
        if (!effective) {
          effective = { id: entityId, ...(overlay.patch || {}) };
        } else {
          effective = { ...effective, ...(overlay.patch || {}) };
        }
      }
    }
    return effective;
  }
}

export const localDb = new IndexedDBLocalDatabase();
