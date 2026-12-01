import { sarahConversationArchiveService, type SarahArchiveCursor } from "../../services/ai/sarahConversationArchiveService";
import { sarahVoiceService } from "../../services/ai/sarahVoiceService";

export type SarahConversationMessage = {
  role: "user" | "assistant";
  text: string;
  createdAt?: string;
  status?: "sending" | "sent" | "offline" | "running" | "waiting_confirmation" | "failed";
  queueId?: string;
  statusText?: string;
  archiveKey?: string;
  messageId?: string;
  messageType?: "text" | "audio";
  audioObjectPath?: string;
  audioMimeType?: string;
  audioDurationMs?: number;
};
export type SarahConversationCursor = SarahArchiveCursor & { messageKey?: string };
export type SarahConversationSnapshot = {
  messages: SarahConversationMessage[];
  generation: number;
  hasMore?: boolean;
  cursor?: SarahConversationCursor | null;
};
export type SarahDailyConversation = {
  id: string;
  accountId: string;
  date: string;
  title: string;
  messages: SarahConversationMessage[];
  updatedAt: string;
  generation: number;
  cloudMigrated?: boolean;
  cloudGeneration?: number;
  lastMessageAt?: string | null;
};
type ClearNotice = { accountId: string; generation: number; date?: string };
const DB = "SarahConversations";
const STORE = "conversations";
const DAILY_STORE = "dailyConversations";
const META = "meta";
const PAGE_SIZE = 25;
const listeners = new Set<(notice: ClearNotice) => void>();
const syncedFingerprints = new Map<string, string>();
let channel: BroadcastChannel | null = null;

const ensureChannel = () => {
  if (channel || typeof BroadcastChannel === "undefined") return;
  channel = new BroadcastChannel("sarah-conversation-clear");
  channel.onmessage = (event: MessageEvent<ClearNotice>) => {
    const notice = event.data;
    if (notice && typeof notice.accountId === "string" && Number.isSafeInteger(notice.generation)) {
      listeners.forEach((listener) => listener(notice));
    }
  };
};

const open = (): Promise<IDBDatabase> => new Promise((resolve, reject) => {
  if (typeof indexedDB === "undefined") return reject(new Error("DURABLE_STORAGE_UNAVAILABLE"));
  const request = indexedDB.open(DB, 3);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "accountId" });
    if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: "accountId" });
    if (!db.objectStoreNames.contains(DAILY_STORE)) {
      const daily = db.createObjectStore(DAILY_STORE, { keyPath: "id" });
      daily.createIndex("account_date", ["accountId", "date"], { unique: true });
      daily.createIndex("account_updated", ["accountId", "updatedAt"]);
    }
  };
  request.onsuccess = () => { request.result.onversionchange = () => request.result.close(); resolve(request.result); };
  request.onerror = () => reject(request.error || new Error("DURABLE_STORAGE_UNAVAILABLE"));
});

const validDate = (date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date);
const belongsToGazaDate = (message: SarahConversationMessage, date: string): boolean => {
  if (typeof message.createdAt !== "string" || !Number.isFinite(Date.parse(message.createdAt))) return false;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Gaza", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(message.createdAt));
  const part = (name: string) => parts.find((item) => item.type === name)?.value || "";
  return `${part("year")}-${part("month")}-${part("day")}` === date;
};
const dailyId = (accountId: string, date: string) => `${accountId}:${date}`;
const hashText = (value: string): string => {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
};
const archiveKeyFor = (message: SarahConversationMessage, index: number): string => {
  if (message.archiveKey) return message.archiveKey;
  if (message.queueId) return `${message.role}:queue:${message.queueId}`;
  return `${message.role}:${message.createdAt || "legacy"}:${hashText(message.text)}:${index}`;
};
const fingerprint = (message: SarahConversationMessage): string => JSON.stringify([
  message.role, message.text, message.createdAt || "", message.status || "",
  message.queueId || "", message.statusText || "",
  message.messageType || "text", message.audioObjectPath || "",
  message.audioMimeType || "", message.audioDurationMs || 0,
]);
const scopeKey = (accountId: string, date: string, key: string) => `${accountId}:${date}:${key}`;
const sortMessages = (messages: SarahConversationMessage[]) => [...messages].sort((a, b) =>
  (Date.parse(a.createdAt || "") || 0) - (Date.parse(b.createdAt || "") || 0)
);
const normalizeMessages = (messages: SarahConversationMessage[]) =>
  messages.map((message, index) => ({ ...message, archiveKey: archiveKeyFor(message, index) }));

const transactionResult = <T>(
  db: IDBDatabase,
  stores: string[],
  mode: IDBTransactionMode,
  run: (tx: IDBTransaction, resolve: (value: T) => void, reject: (error: unknown) => void) => void,
): Promise<T> => new Promise((resolve, reject) => {
  const tx = db.transaction(stores, mode);
  run(tx, resolve, reject);
  tx.onerror = () => reject(tx.error || new Error("CONVERSATION_TRANSACTION_FAILED"));
  tx.onabort = () => reject(tx.error || new Error("CONVERSATION_TRANSACTION_ABORTED"));
});

const localRead = async (accountId: string, date: string): Promise<SarahDailyConversation | undefined> => {
  const db = await open();
  try {
    return await transactionResult(db, [DAILY_STORE], "readonly", (tx, resolve) => {
      const request = tx.objectStore(DAILY_STORE).get(dailyId(accountId, date));
      request.onsuccess = () => resolve(request.result as SarahDailyConversation | undefined);
    });
  } finally { db.close(); }
};

const localWrite = async (conversation: SarahDailyConversation): Promise<void> => {
  const db = await open();
  try {
    await transactionResult(db, [DAILY_STORE], "readwrite", (tx, resolve) => {
      tx.objectStore(DAILY_STORE).put(conversation);
      tx.oncomplete = () => resolve(undefined);
    });
  } finally { db.close(); }
};

const rememberSynced = (accountId: string, date: string, messages: SarahConversationMessage[]) => {
  for (const message of messages) {
    if (!message.archiveKey) continue;
    syncedFingerprints.set(scopeKey(accountId, date, message.archiveKey), fingerprint(message));
  }
};

const toArchiveMessages = (messages: SarahConversationMessage[]) => normalizeMessages(messages).map((message) => ({
  messageKey: message.archiveKey || "",
  role: message.role,
  text: message.text,
  createdAt: message.createdAt,
  status: message.status,
  queueId: message.queueId,
  statusText: message.statusText,
  messageType: message.messageType || "text",
  audioObjectPath: message.audioObjectPath,
  audioMimeType: message.audioMimeType,
  audioDurationMs: message.audioDurationMs,
}));

const mergeMessages = (existing: SarahConversationMessage[], incoming: SarahConversationMessage[]) => {
  const merged = new Map<string, SarahConversationMessage>();
  normalizeMessages(existing).forEach((message, index) => merged.set(message.archiveKey || archiveKeyFor(message, index), message));
  normalizeMessages(incoming).forEach((message, index) => merged.set(message.archiveKey || archiveKeyFor(message, index), message));
  return sortMessages([...merged.values()]);
};

export const sarahConversationStore = {
  subscribeToClear(listener: (notice: ClearNotice) => void): () => void {
    ensureChannel();
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  async load(accountId: string): Promise<SarahConversationSnapshot> {
    if (!accountId) throw new Error("ACCOUNT_REQUIRED");
    const db = await open();
    try {
      return await transactionResult(db, [STORE, META], "readonly", (tx, resolve) => {
        const rowRequest = tx.objectStore(STORE).get(accountId);
        const metaRequest = tx.objectStore(META).get(accountId);
        let row: any;
        let meta: any;
        rowRequest.onsuccess = () => { row = rowRequest.result; };
        metaRequest.onsuccess = () => { meta = metaRequest.result; };
        tx.oncomplete = () => resolve({
          messages: Array.isArray(row?.messages) ? row.messages : [],
          generation: Number.isSafeInteger(meta?.generation) && meta.generation >= 0 ? meta.generation : 0,
        });
      });
    } finally { db.close(); }
  },

  async save(accountId: string, messages: SarahConversationMessage[], generation: number): Promise<void> {
    if (!accountId) throw new Error("ACCOUNT_REQUIRED");
    if (!Number.isSafeInteger(generation) || generation < 0) throw new Error("INVALID_CONVERSATION_GENERATION");
    if (messages.length > 500) messages = messages.slice(-500);
    const updatedAt = new Date().toISOString();
    const db = await open();
    try {
      await transactionResult(db, [STORE, META], "readwrite", (tx, resolve) => {
        const meta = tx.objectStore(META);
        const rows = tx.objectStore(STORE);
        const request = meta.get(accountId);
        request.onsuccess = () => {
          const current = Number.isSafeInteger(request.result?.generation) && request.result.generation >= 0 ? request.result.generation : 0;
          if (current === generation) rows.put({ accountId, messages, updatedAt, generation });
        };
        tx.oncomplete = () => resolve(undefined);
      });
    } finally { db.close(); }
  },

  async ensureDaily(accountId: string, date: string, title: string): Promise<SarahDailyConversation> {
    if (!accountId) throw new Error("ACCOUNT_REQUIRED");
    if (!validDate(date) || !title.trim()) throw new Error("INVALID_DAILY_CONVERSATION");
    const id = dailyId(accountId, date);
    const db = await open();
    try {
      return await transactionResult(db, [STORE, DAILY_STORE], "readwrite", (tx, resolve, reject) => {
        const daily = tx.objectStore(DAILY_STORE);
        const request = daily.get(id);
        let result: SarahDailyConversation | undefined;
        request.onsuccess = () => {
          if (request.result) {
            result = request.result as SarahDailyConversation;
            return;
          }
          const legacyRequest = tx.objectStore(STORE).get(accountId);
          legacyRequest.onsuccess = () => {
            const legacy = legacyRequest.result;
            result = {
              id, accountId, date, title,
              messages: Array.isArray(legacy?.messages)
                ? legacy.messages.filter((message: SarahConversationMessage) => belongsToGazaDate(message, date))
                : [],
              updatedAt: new Date().toISOString(),
              generation: 0,
              cloudMigrated: false,
            };
            daily.add(result);
          };
        };
        tx.oncomplete = () => {
          if (result) resolve(result);
          else reject(new Error("DAILY_CONVERSATION_CREATE_FAILED"));
        };
      });
    } finally { db.close(); }
  },

  async listDaily(accountId: string): Promise<SarahDailyConversation[]> {
    if (!accountId) throw new Error("ACCOUNT_REQUIRED");
    try {
      const cloud = await sarahConversationArchiveService.listDaily(accountId, 100);
      const mapped = cloud.map((item) => ({
        ...item,
        messages: [],
        generation: item.generation,
        cloudMigrated: true,
        cloudGeneration: item.generation,
      }));
      const db = await open();
      try {
        await transactionResult(db, [DAILY_STORE], "readwrite", (tx, resolve) => {
          const store = tx.objectStore(DAILY_STORE);
          for (const item of mapped) {
            const request = store.get(dailyId(accountId, item.date));
            request.onsuccess = () => {
              const local = request.result as SarahDailyConversation | undefined;
              store.put({
                ...item,
                id: dailyId(accountId, item.date),
                messages: local?.messages || [],
                generation: local ? local.generation : item.generation,
                cloudMigrated: local ? Boolean(local.cloudMigrated) : true,
                cloudGeneration: local ? local.cloudGeneration : item.generation,
              });
            };
          }
          tx.oncomplete = () => resolve(undefined);
        });
      } finally { db.close(); }
      return mapped.sort((a, b) => b.date.localeCompare(a.date));
    } catch {
      const db = await open();
      try {
        return await transactionResult(db, [DAILY_STORE], "readonly", (tx, resolve) => {
          const request = tx.objectStore(DAILY_STORE).index("account_date")
            .getAll(IDBKeyRange.bound([accountId, ""], [accountId, "\uffff"]));
          request.onsuccess = () => resolve((request.result as SarahDailyConversation[]).sort((a, b) => b.date.localeCompare(a.date)));
        });
      } finally { db.close(); }
    }
  },

  async loadDaily(accountId: string, date: string, title: string): Promise<SarahConversationSnapshot> {
    const local = await this.ensureDaily(accountId, date, title);
    let cached = normalizeMessages(local.messages);

    try {
      const cloudConversation = await sarahConversationArchiveService.getDaily(accountId, date, title);
      const cloudGeneration = cloudConversation.generation;
      const hasLocalCloudGeneration = Number.isSafeInteger(local.cloudGeneration);
      const localCloudGeneration = hasLocalCloudGeneration
        ? Number(local.cloudGeneration)
        : cloudGeneration;

      // A clear from another device advances the server generation. Never
      // resurrect an old local transcript, including a cache that predates the
      // first cloud sync, after that authoritative clear.
      if ((hasLocalCloudGeneration && localCloudGeneration !== cloudGeneration)
        || (!hasLocalCloudGeneration && cloudGeneration > 0)) {
        cached = [];
        for (const key of [...syncedFingerprints.keys()]) {
          if (key.startsWith(`${accountId}:${date}:`)) syncedFingerprints.delete(key);
        }
      }

      if (!local.cloudMigrated && cached.length) {
        await sarahConversationArchiveService.saveMessages(
          accountId, date, title, cloudGeneration, toArchiveMessages(cached),
        );
        rememberSynced(accountId, date, cached);
      } else if (local.cloudMigrated && localCloudGeneration === cloudGeneration) {
        rememberSynced(accountId, date, cached);
      }

      const page = await sarahConversationArchiveService.loadPage(accountId, date, null, PAGE_SIZE);
      rememberSynced(accountId, date, page.messages);
      const merged = mergeMessages(cached, page.messages);
      await localWrite({
        ...local,
        title,
        messages: merged.slice(-500),
        updatedAt: new Date().toISOString(),
        cloudMigrated: true,
        cloudGeneration,
      });
      return {
        messages: page.messages,
        generation: local.generation,
        hasMore: page.hasMore,
        cursor: page.cursor,
      };
    } catch (error) {
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        return {
          messages: cached.slice(-PAGE_SIZE),
          generation: local.generation,
          hasMore: cached.length > PAGE_SIZE,
          cursor: cached.length > PAGE_SIZE ? {
            createdAt: cached[cached.length - PAGE_SIZE]?.createdAt || "",
            id: cached[cached.length - PAGE_SIZE]?.messageId || cached[cached.length - PAGE_SIZE]?.archiveKey || "local-cursor",
            messageKey: cached[cached.length - PAGE_SIZE]?.archiveKey,
          } : null,
        };
      }
      throw error;
    }
  },

  async loadOlderDaily(
    accountId: string,
    date: string,
    cursor: SarahConversationCursor,
    limit = PAGE_SIZE,
  ): Promise<SarahConversationSnapshot> {
    if (!accountId || !validDate(date) || !cursor?.createdAt || !cursor.id) throw new Error("INVALID_CONVERSATION_CURSOR");
    try {
      const page = await sarahConversationArchiveService.loadPage(accountId, date, cursor, limit);
      rememberSynced(accountId, date, page.messages);
      const local = await localRead(accountId, date);
      if (local) {
        await localWrite({ ...local, messages: mergeMessages(local.messages, page.messages).slice(-500) });
      }
      return { messages: page.messages, generation: local?.generation || 0, hasMore: page.hasMore, cursor: page.cursor };
    } catch (error) {
      const local = await localRead(accountId, date);
      const rows = local?.messages || [];
      const cursorIndex = rows.findIndex((message) =>
        (cursor.messageKey && message.archiveKey === cursor.messageKey)
        || (cursor.id && message.messageId === cursor.id)
        || (message.createdAt === cursor.createdAt && message.archiveKey === cursor.messageKey)
      );
      if (cursorIndex <= 0) throw error;
      const start = Math.max(0, cursorIndex - limit);
      const older = rows.slice(start, cursorIndex);
      const first = older[0];
      return {
        messages: older,
        generation: local?.generation || 0,
        hasMore: start > 0,
        cursor: first?.createdAt ? {
          createdAt: first.createdAt,
          id: first.messageId || first.archiveKey || "",
          messageKey: first.archiveKey,
        } : null,
      };
    }
  },

  async searchArchive(accountId: string, query: string, limit = 30) {
    if (!accountId || query.trim().length < 2) return [];
    return sarahConversationArchiveService.search(accountId, query.trim(), limit);
  },

  async saveDaily(accountId: string, date: string, messages: SarahConversationMessage[], generation: number, title: string): Promise<void> {
    if (!accountId || !validDate(date)) throw new Error("INVALID_DAILY_CONVERSATION");
    if (!Number.isSafeInteger(generation) || generation < 0) throw new Error("INVALID_CONVERSATION_GENERATION");
    const normalizedIncoming = normalizeMessages(messages);
    const existing = await localRead(accountId, date);
    if ((existing && existing.generation !== generation) || (!existing && generation !== 0)) return;
    const cloudGeneration = existing?.cloudGeneration ?? 0;
    const merged = mergeMessages(existing?.messages || [], normalizedIncoming);
    // The browser cache is intentionally bounded. The cloud archive is not.
    const bounded = merged.length > 500 ? merged.slice(-500) : merged;
    await localWrite({
      id: dailyId(accountId, date),
      accountId,
      date,
      title,
      messages: bounded,
      updatedAt: new Date().toISOString(),
      generation,
      cloudMigrated: existing?.cloudMigrated || false,
      cloudGeneration,
    });

    const dirty = bounded.filter((message) => {
      const key = message.archiveKey || "";
      return !key || syncedFingerprints.get(scopeKey(accountId, date, key)) !== fingerprint(message);
    });
    if (!dirty.length || (typeof navigator !== "undefined" && navigator.onLine === false)) return;

    await sarahConversationArchiveService.saveMessages(
      accountId, date, title, cloudGeneration, toArchiveMessages(dirty),
    );
    rememberSynced(accountId, date, dirty);
    const latest = await localRead(accountId, date);
    if (latest) await localWrite({ ...latest, cloudMigrated: true, cloudGeneration });
  },

  async clearDaily(accountId: string, date: string, title: string): Promise<number> {
    if (!accountId || !validDate(date)) throw new Error("INVALID_DAILY_CONVERSATION");
    const audioPaths = await sarahConversationArchiveService.listAudioPaths(accountId, date);
    const cloudGeneration = await sarahConversationArchiveService.clearDaily(accountId, date, title);
    // Conversation deletion is authoritative even if a best-effort Storage cleanup fails.
    await sarahVoiceService.remove(accountId, audioPaths).catch(() => undefined);
    const db = await open();
    let nextGeneration = 0;
    try {
      await transactionResult(db, [DAILY_STORE], "readwrite", (tx, resolve) => {
        const store = tx.objectStore(DAILY_STORE);
        const id = dailyId(accountId, date);
        const request = store.get(id);
        request.onsuccess = () => {
          const current = request.result as SarahDailyConversation | undefined;
          nextGeneration = Math.max((current?.generation || 0) + 1, cloudGeneration);
          store.put({
            id, accountId, date, title,
            messages: [],
            updatedAt: new Date().toISOString(),
            generation: nextGeneration,
            cloudMigrated: true,
            cloudGeneration,
          } satisfies SarahDailyConversation);
        };
        tx.oncomplete = () => resolve(undefined);
      });
    } finally { db.close(); }
    for (const key of [...syncedFingerprints.keys()]) {
      if (key.startsWith(`${accountId}:${date}:`)) syncedFingerprints.delete(key);
    }
    ensureChannel();
    channel?.postMessage({ accountId, generation: nextGeneration, date });
    return nextGeneration;
  },

  async clear(accountId: string): Promise<number> {
    if (!accountId) throw new Error("ACCOUNT_REQUIRED");
    const db = await open();
    try {
      return await transactionResult(db, [STORE, META], "readwrite", (tx, resolve) => {
        const rows = tx.objectStore(STORE), meta = tx.objectStore(META);
        const request = meta.get(accountId);
        let nextGeneration = 0;
        request.onsuccess = () => {
          const current = Number.isSafeInteger(request.result?.generation) && request.result.generation >= 0 ? request.result.generation : 0;
          if (current >= Number.MAX_SAFE_INTEGER) { tx.abort(); return; }
          nextGeneration = current + 1;
          rows.delete(accountId);
          meta.put({ accountId, generation: nextGeneration, clearedAt: new Date().toISOString() });
        };
        tx.oncomplete = () => { ensureChannel(); channel?.postMessage({ accountId, generation: nextGeneration }); resolve(nextGeneration); };
      });
    } finally { db.close(); }
  },
};
