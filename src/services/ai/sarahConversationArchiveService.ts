import {
  getFreshSupabaseAuthToken,
  getStoredSupabaseAuthSession,
  invokeSupabaseRpc,
} from "../supabase/client";

export type SarahArchiveMessage = {
  messageId?: string;
  messageKey: string;
  archiveKey?: string;
  role: "user" | "assistant";
  text: string;
  createdAt?: string;
  status?: "sending" | "sent" | "offline" | "running" | "waiting_confirmation" | "failed";
  queueId?: string;
  statusText?: string;
  messageType?: "text" | "audio";
  audioObjectPath?: string;
  audioMimeType?: string;
  audioDurationMs?: number;
};

export type SarahArchiveCursor = { createdAt: string; id: string };

export type SarahArchivePage = {
  messages: SarahArchiveMessage[];
  hasMore: boolean;
  cursor: SarahArchiveCursor | null;
};

export type SarahArchiveConversation = {
  id: string;
  accountId: string;
  date: string;
  title: string;
  updatedAt: string;
  lastMessageAt: string | null;
  generation: number;
  messages: SarahArchiveMessage[];
};

export type SarahArchiveSearchResult = {
  conversationId: string;
  date: string;
  title: string;
  messageId: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
};

const assertAccount = (expectedAuthUserId: string) => {
  if (!expectedAuthUserId || getStoredSupabaseAuthSession()?.user?.id !== expectedAuthUserId) {
    throw new Error("ACCOUNT_CHANGED");
  }
};

const rpc = async <T>(
  expectedAuthUserId: string,
  name: string,
  payload?: Record<string, unknown>,
): Promise<T> => {
  assertAccount(expectedAuthUserId);
  const auth = await getFreshSupabaseAuthToken();
  if (!auth.token) throw new Error(auth.reason || "AUTH_SESSION_REQUIRED");
  assertAccount(expectedAuthUserId);
  const result = await invokeSupabaseRpc<T>(name, payload, auth.token);
  assertAccount(expectedAuthUserId);
  if (result.error) throw new Error(result.error);
  if (result.data === null) throw new Error("SARAH_ARCHIVE_EMPTY_RESPONSE");
  return result.data;
};

const asString = (value: unknown): string => typeof value === "string" ? value : "";
const mapMessage = (row: Record<string, unknown>): SarahArchiveMessage => ({
  messageId: asString(row.message_id),
  messageKey: asString(row.message_key),
  archiveKey: asString(row.message_key),
  role: row.role === "assistant" ? "assistant" : "user",
  text: asString(row.content),
  createdAt: asString(row.created_at),
  status: typeof row.status === "string" ? row.status as SarahArchiveMessage["status"] : undefined,
  queueId: typeof row.queue_id === "string" ? row.queue_id : undefined,
  statusText: typeof row.status_text === "string" ? row.status_text : undefined,
  messageType: row.message_type === "audio" ? "audio" : "text",
  audioObjectPath: typeof row.audio_object_path === "string" ? row.audio_object_path : undefined,
  audioMimeType: typeof row.audio_mime_type === "string" ? row.audio_mime_type : undefined,
  audioDurationMs: typeof row.audio_duration_ms === "number" && Number.isSafeInteger(row.audio_duration_ms)
    ? row.audio_duration_ms : undefined,
});

export const sarahConversationArchiveService = {
  async getDaily(expectedAuthUserId: string, date: string, title: string): Promise<Omit<SarahArchiveConversation, "messages">> {
    const row = await rpc<Record<string, unknown>>(expectedAuthUserId, "sarah_conversation_get_daily", {
      p_conversation_date: date,
      p_title: title,
    });
    return {
      id: asString(row.id),
      accountId: expectedAuthUserId,
      date: asString(row.date) || date,
      title: asString(row.title) || title,
      updatedAt: asString(row.updatedAt),
      lastMessageAt: typeof row.lastMessageAt === "string" ? row.lastMessageAt : null,
      generation: Number.isSafeInteger(Number(row.generation)) ? Number(row.generation) : 0,
    };
  },

  async listDaily(expectedAuthUserId: string, limit = 100): Promise<SarahArchiveConversation[]> {
    const rows = await rpc<Record<string, unknown>[]>(expectedAuthUserId, "sarah_conversation_list_daily", {
      p_limit: limit,
    });
    return rows.map((row) => ({
      id: asString(row.id),
      accountId: expectedAuthUserId,
      date: asString(row.conversation_date),
      title: asString(row.title),
      updatedAt: asString(row.updated_at),
      lastMessageAt: typeof row.last_message_at === "string" ? row.last_message_at : null,
      generation: Number.isSafeInteger(Number(row.generation)) ? Number(row.generation) : 0,
      messages: [],
    }));
  },

  async loadPage(
    expectedAuthUserId: string,
    date: string,
    before: SarahArchiveCursor | null = null,
    limit = 25,
  ): Promise<SarahArchivePage> {
    const rows = await rpc<Record<string, unknown>[]>(expectedAuthUserId, "sarah_conversation_load_page", {
      p_conversation_date: date,
      p_before_created_at: before?.createdAt ?? null,
      p_before_id: before?.id ?? null,
      p_limit: limit,
    });
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const messages = pageRows.map(mapMessage).reverse();
    const oldest = messages[0];
    return {
      messages,
      hasMore,
      cursor: oldest?.messageId && oldest.createdAt
        ? { createdAt: oldest.createdAt, id: oldest.messageId }
        : null,
    };
  },

  async saveMessages(
    expectedAuthUserId: string,
    date: string,
    title: string,
    generation: number,
    messages: SarahArchiveMessage[],
  ): Promise<void> {
    for (let offset = 0; offset < messages.length; offset += 50) {
      const batch = messages.slice(offset, offset + 50).map((message) => ({
        messageKey: message.messageKey,
        role: message.role,
        text: message.text,
        createdAt: message.createdAt || new Date().toISOString(),
        status: message.status || null,
        queueId: message.queueId || null,
        statusText: message.statusText || null,
        messageType: message.messageType || "text",
        audioObjectPath: message.audioObjectPath || null,
        audioMimeType: message.audioMimeType || null,
        audioDurationMs: message.audioDurationMs ?? null,
      }));
      await rpc<Record<string, unknown>>(expectedAuthUserId, "sarah_conversation_save_messages", {
        p_conversation_date: date,
        p_title: title,
        p_generation: generation,
        p_messages: batch,
      });
    }
  },

  async search(
    expectedAuthUserId: string,
    query: string,
    limit = 30,
  ): Promise<SarahArchiveSearchResult[]> {
    const rows = await rpc<Record<string, unknown>[]>(expectedAuthUserId, "sarah_conversation_search", {
      p_query: query,
      p_limit: limit,
    });
    return rows.map((row) => ({
      conversationId: asString(row.conversation_id),
      date: asString(row.conversation_date),
      title: asString(row.conversation_title),
      messageId: asString(row.message_id),
      role: row.role === "assistant" ? "assistant" : "user",
      text: asString(row.content),
      createdAt: asString(row.created_at),
    }));
  },

  async listAudioPaths(expectedAuthUserId: string, date: string): Promise<string[]> {
    const rows = await rpc<Record<string, unknown>[]>(expectedAuthUserId, "sarah_conversation_list_audio_paths", {
      p_conversation_date: date,
    });
    return rows.map((row) => asString(row.audio_object_path)).filter(Boolean);
  },

  async clearDaily(expectedAuthUserId: string, date: string, title: string): Promise<number> {
    const generation = await rpc<number>(expectedAuthUserId, "sarah_conversation_clear_daily", {
      p_conversation_date: date,
      p_title: title,
    });
    const parsed = Number(generation);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("SARAH_ARCHIVE_INVALID_GENERATION");
    return parsed;
  },
};
