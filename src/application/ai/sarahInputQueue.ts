/**
 * Sarah's pre-execution durable input queue.
 * This is intentionally separate from the operational Outbox and fails closed
 * when IndexedDB is unavailable. It never stores credentials or BINs.
 */
export type SarahInputKind = "text" | "audio";
export type SarahInputState =
  | "QUEUED_OFFLINE" | "READY_TO_SEND" | "UPLOADING" | "SENT_TO_AI"
  | "WAITING_FOR_TOOL_EXECUTION" | "WAITING_FOR_CONFIRMATION"
  | "WAITING_FOR_CLARIFICATION" | "COMPLETED" | "NEEDS_ATTENTION";

export const canResumeBinConfirmationState = (state: SarahInputState): boolean =>
  state === "WAITING_FOR_CONFIRMATION" || state === "NEEDS_ATTENTION";

export interface SarahInputRecord {
  id: string;
  actorAccountId: string;
  deviceId: string;
  sequence: number;
  createdAt: string;
  /** Daily transcript this independent task belongs to. */
  conversationDate?: string;
  kind: SarahInputKind;
  state: SarahInputState;
  text?: string;
  audioBlob?: Blob;
  audioMimeType?: string;
  audioObjectPath?: string;
  audioDurationMs?: number;
  correlationId: string;
  /** Immutable original history used to preserve the server task hash across retries/resumes. */
  historySnapshot?: { role: "user" | "assistant"; text: string }[];
  aiRequestId?: string;
  pendingBinAction?: { token: string; name: string; args: Record<string, unknown>; actionRequestId: string };
  resultRef?: string;
  lastErrorCode?: string;
  attempts: number;
  /** Lease expiry prevents other tabs from treating an active provider call as interrupted. */
  uploadLeaseUntil?: string;
}

export const isPendingBinConfirmationRecord = (
  row: SarahInputRecord | undefined,
  accountId: string,
): row is SarahInputRecord => Boolean(
  row
  && row.actorAccountId === accountId
  && row.state === "WAITING_FOR_CONFIRMATION"
  && Boolean(row.pendingBinAction)
  && Boolean(row.text)
);

const DB_NAME = "SarahDurableInputQueue";
const DB_VERSION = 2;
const STORE = "inputs";
const META = "meta";
const MAX_TEXT_CHARS = 20_000;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_PENDING_RECORDS = 25;
const MAX_PENDING_AUDIO_BYTES = 100 * 1024 * 1024;
const allowed: Record<SarahInputState, SarahInputState[]> = {
  QUEUED_OFFLINE: ["READY_TO_SEND", "NEEDS_ATTENTION"],
  READY_TO_SEND: ["UPLOADING", "QUEUED_OFFLINE", "NEEDS_ATTENTION"],
  UPLOADING: ["SENT_TO_AI", "WAITING_FOR_CONFIRMATION", "READY_TO_SEND", "QUEUED_OFFLINE", "NEEDS_ATTENTION"],
  SENT_TO_AI: ["WAITING_FOR_TOOL_EXECUTION", "WAITING_FOR_CONFIRMATION", "WAITING_FOR_CLARIFICATION", "COMPLETED", "NEEDS_ATTENTION"],
  WAITING_FOR_TOOL_EXECUTION: ["WAITING_FOR_CONFIRMATION", "WAITING_FOR_CLARIFICATION", "COMPLETED", "NEEDS_ATTENTION"],
  WAITING_FOR_CONFIRMATION: ["READY_TO_SEND", "COMPLETED", "NEEDS_ATTENTION"],
  WAITING_FOR_CLARIFICATION: ["READY_TO_SEND", "COMPLETED", "NEEDS_ATTENTION"],
  COMPLETED: [],
  NEEDS_ATTENTION: ["READY_TO_SEND", "COMPLETED"],
};

const openDb = (): Promise<IDBDatabase> => new Promise((resolve, reject) => {
  if (typeof indexedDB === "undefined") return reject(new Error("DURABLE_STORAGE_UNAVAILABLE"));
  const request = indexedDB.open(DB_NAME, DB_VERSION);
  request.onupgradeneeded = () => {
    const db = request.result;
    const tx = request.transaction;
    if (!tx) return;
    const store = db.objectStoreNames.contains(STORE)
      ? tx.objectStore(STORE)
      : db.createObjectStore(STORE, { keyPath: "id" });
    if (!store.indexNames.contains("account_sequence")) {
      store.createIndex("account_sequence", ["actorAccountId", "sequence"], { unique: true });
    }
    if (!store.indexNames.contains("account_state")) {
      store.createIndex("account_state", ["actorAccountId", "state"]);
    }
    if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
  };
  request.onblocked = () => reject(new Error("DURABLE_STORAGE_UPGRADE_BLOCKED"));
  request.onsuccess = () => { request.result.onversionchange = () => request.result.close(); resolve(request.result); };
  request.onerror = () => reject(request.error || new Error("DURABLE_STORAGE_UNAVAILABLE"));
});

const requestValue = <T>(req: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

export const canRecoverObservedUpload = (
  observed: SarahInputRecord,
  current: SarahInputRecord | undefined,
  accountId: string,
): boolean => Boolean(
  current &&
  current.actorAccountId === accountId &&
  current.state === "UPLOADING" &&
  current.uploadLeaseUntil === observed.uploadLeaseUntil &&
  uploadLeaseExpired(current)
);

export const uploadLeaseExpired = (row: SarahInputRecord): boolean => {
  if (!row.uploadLeaseUntil) return true;
  const expires = Date.parse(row.uploadLeaseUntil);
  return !Number.isFinite(expires) || expires <= Date.now();
};

export const sarahInputQueue = {
  async enqueue(input: Omit<SarahInputRecord, "sequence" | "createdAt" | "attempts">): Promise<SarahInputRecord> {
    if (!input.actorAccountId || !input.deviceId || !input.id || !input.correlationId) throw new Error("INVALID_QUEUE_INPUT");
    if (input.kind !== "text" && input.kind !== "audio") throw new Error("INVALID_QUEUE_KIND");
    if (input.state !== "QUEUED_OFFLINE" && input.state !== "READY_TO_SEND") throw new Error("INVALID_INITIAL_QUEUE_STATE");
    if (input.kind === "text" && input.audioBlob) throw new Error("TEXT_INPUT_CANNOT_INCLUDE_AUDIO");
    if (input.kind === "audio" && input.text) throw new Error("AUDIO_INPUT_CANNOT_INCLUDE_TEXT");
    if (input.kind === "text" && !input.text?.trim()) throw new Error("EMPTY_TEXT_INPUT");
    if (input.kind === "text" && (input.text?.length ?? 0) > MAX_TEXT_CHARS) throw new Error("TEXT_INPUT_TOO_LARGE");
    if (input.kind === "audio" && !(input.audioBlob instanceof Blob)) throw new Error("AUDIO_BLOB_REQUIRED");
    if (input.kind === "audio" && input.audioBlob && input.audioBlob.size > MAX_AUDIO_BYTES) throw new Error("AUDIO_INPUT_TOO_LARGE");
    if (input.kind === "audio" && !input.audioMimeType) throw new Error("AUDIO_MIME_TYPE_REQUIRED");
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE, META], "readwrite");
      const store = tx.objectStore(STORE), meta = tx.objectStore(META);
      const key = `sequence:${input.actorAccountId}`;
      const accountRange = IDBKeyRange.bound([input.actorAccountId, 0], [input.actorAccountId, Number.MAX_SAFE_INTEGER]);
      const cursorRequest = store.index("account_sequence").openCursor(accountRange);
      let record: SarahInputRecord | undefined;
      let pendingCount = 0;
      let pendingAudioBytes = 0;
      let abortReason: Error | null = null;
      cursorRequest.onerror = () => { abortReason = new Error("QUEUE_CAPACITY_CHECK_FAILED"); tx.abort(); };
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (cursor) {
          const existing = cursor.value as SarahInputRecord;
          if (existing.state !== "COMPLETED") {
            pendingCount += 1;
            pendingAudioBytes += existing.audioBlob instanceof Blob ? existing.audioBlob.size : 0;
          }
          cursor.continue();
          return;
        }
        if (pendingCount >= MAX_PENDING_RECORDS) {
          abortReason = new Error("QUEUE_PENDING_LIMIT_REACHED");
          tx.abort();
          return;
        }
        const newAudioBytes = input.audioBlob instanceof Blob ? input.audioBlob.size : 0;
        if (pendingAudioBytes + newAudioBytes > MAX_PENDING_AUDIO_BYTES) {
          abortReason = new Error("QUEUE_AUDIO_BUDGET_EXCEEDED");
          tx.abort();
          return;
        }
        const get = meta.get(key);
        get.onerror = () => { abortReason = new Error("QUEUE_SEQUENCE_READ_FAILED"); tx.abort(); };
        get.onsuccess = () => {
          const sequence = Number(get.result || 0) + 1;
          meta.put(sequence, key);
          record = { ...input, sequence, createdAt: new Date().toISOString(), attempts: 0 };
          store.add(record);
        };
      };
      tx.oncomplete = () => { db.close(); if (record) resolve(record); else reject(new Error("QUEUE_WRITE_INCOMPLETE")); };
      tx.onerror = () => { db.close(); reject(abortReason || tx.error || new Error("QUEUE_WRITE_FAILED")); };
      tx.onabort = () => { db.close(); reject(abortReason || tx.error || new Error("QUEUE_WRITE_ABORTED")); };
    });
  },

  async list(accountId: string): Promise<SarahInputRecord[]> {
    if (!accountId) throw new Error("ACCOUNT_REQUIRED");
    const db = await openDb();
    try {
      const tx = db.transaction(STORE, "readonly");
      const rows = await requestValue(tx.objectStore(STORE).index("account_sequence").getAll(IDBKeyRange.bound([accountId, 0], [accountId, Number.MAX_SAFE_INTEGER])));
      return rows as SarahInputRecord[];
    } finally { db.close(); }
  },

  async transition(accountId: string, id: string, next: SarahInputState, details: Partial<Pick<SarahInputRecord, "aiRequestId" | "pendingBinAction" | "resultRef" | "lastErrorCode">> = {}): Promise<SarahInputRecord> {
    if (!accountId) throw new Error("ACCOUNT_REQUIRED");
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite"), store = tx.objectStore(STORE);
      const get = store.get(id); let updated: SarahInputRecord | undefined;
      get.onsuccess = () => {
        const current = get.result as SarahInputRecord | undefined;
        if (!current || current.actorAccountId !== accountId) { tx.abort(); return; }
        if (!allowed[current.state].includes(next)) { tx.abort(); return; }
        updated = { ...current, ...details, state: next, uploadLeaseUntil: next === "UPLOADING" ? new Date(Date.now() + 5 * 60 * 1000).toISOString() : undefined, lastErrorCode: next === "READY_TO_SEND" || next === "COMPLETED" ? undefined : details.lastErrorCode ?? current.lastErrorCode, attempts: current.attempts + (next === "UPLOADING" ? 1 : 0) };
        if (next === "COMPLETED") {
          delete updated.text;
          delete updated.audioBlob;
          delete updated.audioMimeType;
          delete updated.pendingBinAction;
        }
        store.put(updated);
      };
      tx.oncomplete = () => { db.close(); if (updated) resolve(updated); else reject(new Error("QUEUE_TRANSITION_REJECTED")); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("QUEUE_TRANSITION_FAILED")); };
      tx.onabort = () => { db.close(); reject(tx.error || new Error("QUEUE_TRANSITION_REJECTED")); };
    });
  },

  async renewUploadLease(accountId: string, id: string): Promise<boolean> {
    if (!accountId || !id) throw new Error("ACCOUNT_REQUIRED");
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite"), store = tx.objectStore(STORE);
      const get = store.get(id);
      let renewed = false;
      get.onsuccess = () => {
        const current = get.result as SarahInputRecord | undefined;
        if (!current || current.actorAccountId !== accountId || current.state !== "UPLOADING") return;
        store.put({
          ...current,
          uploadLeaseUntil: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        });
        renewed = true;
      };
      tx.oncomplete = () => { db.close(); resolve(renewed); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("QUEUE_LEASE_RENEW_FAILED")); };
      tx.onabort = () => { db.close(); reject(tx.error || new Error("QUEUE_LEASE_RENEW_ABORTED")); };
    });
  },

  /**
   * On restart, an upload may have reached the provider before the app closed.
   * Without server idempotency, do not auto-resend: surface it for review.
   */
  async recoverInterruptedUploads(accountId: string): Promise<number> {
    if (!accountId) throw new Error("ACCOUNT_REQUIRED");
    const pending = await this.list(accountId);
    const interrupted = pending.filter((row) => row.state === "UPLOADING" && uploadLeaseExpired(row));
    let recovered = 0;
    for (const observed of interrupted) {
      const db = await openDb();
      try {
        const outcome = await new Promise<"recovered" | "changed" | "error">((resolve, reject) => {
          const tx = db.transaction(STORE, "readwrite");
          const store = tx.objectStore(STORE);
          const get = store.get(observed.id);
          let result: "recovered" | "changed" | "error" = "changed";
          get.onsuccess = () => {
            const current = get.result as SarahInputRecord | undefined;
            // Compare-and-set inside the same transaction: account, state, and
            // observed lease must still match and be expired before recovery.
            if (!canRecoverObservedUpload(observed, current, accountId)) return;
            store.put({ ...current, state: "NEEDS_ATTENTION",
              lastErrorCode: "UPLOAD_INTERRUPTED_REQUIRES_REVIEW",
              uploadLeaseUntil: undefined });
            result = "recovered";
          };
          tx.oncomplete = () => resolve(result);
          tx.onerror = () => reject(tx.error || new Error("QUEUE_RECOVERY_FAILED"));
          tx.onabort = () => reject(tx.error || new Error("QUEUE_RECOVERY_ABORTED"));
        });
        if (outcome === "recovered") recovered += 1;
      } finally { db.close(); }
    }
    return recovered;
  },

  /** Remove only this account's completed records after a conservative retention period. */
  async pruneCompleted(accountId: string, olderThanDays = 30): Promise<number> {
    if (!accountId) throw new Error("ACCOUNT_REQUIRED");
    if (!Number.isFinite(olderThanDays) || olderThanDays < 1 || olderThanDays > 365) throw new Error("INVALID_RETENTION_PERIOD");
    const cutoff = Date.now() - olderThanDays * 24 * 60 * 60 * 1000;
    const rows = await this.list(accountId);
    const eligible = rows.filter((row) => row.actorAccountId === accountId && row.state === "COMPLETED" && Number.isFinite(Date.parse(row.createdAt)) && Date.parse(row.createdAt) < cutoff);
    if (!eligible.length) return 0;
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite"), store = tx.objectStore(STORE);
      let removed = 0;
      for (const row of eligible) {
        const get = store.get(row.id);
        get.onsuccess = () => {
          const latest = get.result as SarahInputRecord | undefined;
          if (latest?.actorAccountId === accountId && latest.state === "COMPLETED" && Date.parse(latest.createdAt) < cutoff) { store.delete(row.id); removed += 1; }
        };
      }
      tx.oncomplete = () => { db.close(); resolve(removed); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("QUEUE_PRUNE_FAILED")); };
      tx.onabort = () => { db.close(); reject(tx.error || new Error("QUEUE_PRUNE_ABORTED")); };
    });
  },

  async remove(accountId: string, id: string): Promise<boolean> {
    if (!accountId) throw new Error("ACCOUNT_REQUIRED");
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite"), store = tx.objectStore(STORE);
      const get = store.get(id); let removed = false;
      get.onsuccess = () => { const row = get.result as SarahInputRecord | undefined; if (row?.actorAccountId === accountId) { store.delete(id); removed = true; } };
      tx.oncomplete = () => { db.close(); resolve(removed); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("QUEUE_REMOVE_FAILED")); };
      tx.onabort = () => { db.close(); reject(tx.error || new Error("QUEUE_REMOVE_ABORTED")); };
    });
  },
};
