import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  "supabase/migrations/20261201110000_sarah_cloud_conversation_archive.sql",
  "utf8",
);
const archiveService = readFileSync("src/services/ai/sarahConversationArchiveService.ts", "utf8");
const store = readFileSync("src/application/ai/sarahConversationStore.ts", "utf8");
const page = readFileSync("src/components/pages/SarahChatPage.tsx", "utf8");

describe("Sarah cloud conversation archive", () => {
  it("stores each message separately with owner isolation and indexed keyset paging", () => {
    expect(migration).toContain("create table if not exists public.sarah_conversations");
    expect(migration).toContain("create table if not exists public.sarah_conversation_messages");
    expect(migration).toContain("enable row level security");
    expect(migration).toContain("revoke all on table public.sarah_conversations from anon, authenticated");
    expect(migration).toContain("public.sarah_ai_assert_use_permission()");
    expect(migration).toContain("sarah_conversation_messages_page_idx");
    expect(migration).toContain("(m.created_at, m.id) < (p_before_created_at, p_before_id)");
  });

  it("provides bounded archive pages, batch writes, and full-archive search", () => {
    expect(migration).toContain("sarah_conversation_load_page");
    expect(migration).toContain("limit (v_limit + 1)");
    expect(migration).toContain("jsonb_array_length(p_messages) > 50");
    expect(migration).toContain("CONVERSATION_GENERATION_CONFLICT");
    expect(migration).toContain("p_generation bigint");
    expect(migration).toContain("sarah_conversation_search");
    expect(migration).toContain("sarah_conversation_messages_search_idx");
  });

  it("binds every archive request to the currently authenticated account", () => {
    expect(archiveService).toContain("getFreshSupabaseAuthToken");
    expect(archiveService).toContain("getStoredSupabaseAuthSession");
    expect(archiveService).toContain("assertAccount(expectedAuthUserId)");
    expect(archiveService).toContain("invokeSupabaseRpc<T>");
    expect(archiveService).toContain("sarah_conversation_save_messages");
  });

  it("keeps IndexedDB as a bounded offline cache while the cloud archive remains complete", () => {
    expect(store).toContain('const PAGE_SIZE = 25');
    expect(store).toContain("messages.length > 500");
    expect(store).toContain("cloudMigrated");
    expect(store).toContain("cloudGeneration");
    expect(store).toContain("sarahConversationArchiveService.saveMessages");
    expect(store).toContain("async loadOlderDaily");
    expect(store).toContain("async searchArchive");
    expect(store).toContain("async clearDaily");
  });

  it("opens with the latest page and prepends older messages without jumping the reader", () => {
    expect(page).toContain("snapshot.hasMore");
    expect(page).toContain("loadOlderMessages");
    expect(page).toContain("scrollRestoreRef.current = { height: previousHeight, top: previousTop }");
    expect(page).toContain("distanceFromBottom < 100");
    expect(page).toContain("تحميل رسائل أقدم");
  });

  it("does not re-download or re-save unchanged history on each render", () => {
    expect(store).toContain("syncedFingerprints");
    expect(store).toContain("const dirty = bounded.filter");
    expect(page.match(/sarahConversationStore\\.listDaily\\(accountId\\)\\.then\\(setDailyConversations\\)/g) || []).toHaveLength(1);
  });
});
