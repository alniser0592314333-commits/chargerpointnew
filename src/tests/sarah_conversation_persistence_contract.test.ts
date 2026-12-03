import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";

const store = readFileSync("src/application/ai/sarahConversationStore.ts", "utf8");
const page = readFileSync("src/components/pages/SarahChatPage.tsx", "utf8");
const queue = readFileSync("src/application/ai/sarahInputQueue.ts", "utf8");
const app = readFileSync("src/App.tsx", "utf8");
const floating = readFileSync("src/components/shell/SarahFloatingAssistant.tsx", "utf8");
const avatar = readFileSync("src/components/pages/SarahAvatar.tsx", "utf8");

describe("Sarah daily conversation persistence", () => {
  it("stores conversations by account and Palestine-local date in durable IndexedDB", () => {
    expect(store).toContain('const DAILY_STORE = "dailyConversations"');
    expect(store).toContain('indexedDB.open(DB, 3)');
    expect(store).toContain('keyPath: "id"');
    expect(store).toContain('createIndex("account_date", ["accountId", "date"]');
    expect(store).toContain("async ensureDaily(accountId: string, date: string, title: string)");
    expect(store).toContain("async listDaily(accountId: string)");
    expect(store).toContain("async loadDaily(accountId: string, date: string, title: string)");
  });

  it("migrates the existing single transcript into today's daily conversation", () => {
    expect(store).toContain('tx.objectStore(STORE).get(accountId)');
    expect(store).toContain("Array.isArray(legacy?.messages)");
    expect(store).toContain("legacy.messages.filter((message: SarahConversationMessage) => belongsToGazaDate(message, date))");
    expect(store).toContain('timeZone: "Asia/Gaza"');
    expect(store).toContain("daily.add(result)");
  });

  it("bounds transcript retention and rejects invalid account/date input", () => {
    expect(store).toContain("messages.length > 500");
    expect(store).toContain("ACCOUNT_REQUIRED");
    expect(store).toContain("INVALID_DAILY_CONVERSATION");
    expect(store).toContain("updatedAt");
  });

  it("hydrates and saves only the selected daily transcript for the active account", () => {
    expect(page).toContain("sarahConversationStore.loadDaily(accountId, selectedDate");
    expect(page).toContain("hydratedDate !== selectedDate");
    expect(page).toContain("sarahConversationStore.saveDaily(accountId, selectedDate, messages");
    expect(page).toContain("isCurrent(accountId, operation)");
    expect(page).toContain("dailyConversationTitle(selectedDate)");
  });

  it("associates every durable input with its original daily conversation", () => {
    expect(queue).toContain("conversationDate?: string");
    expect(page).toContain("conversationDate: selectedDate");
    expect(page).toContain('(item.conversationDate || gazaDateKey()) === selectedDate');
  });

  it("persists each assistant answer before marking its input complete", () => {
    const sendIndex = page.indexOf("const response = await sendWithLocalActions(\n          clean,");
    const sendSave = page.indexOf("sarahConversationStore.saveDaily(accountId, selectedDate, completedMessages", sendIndex);
    const sendComplete = page.indexOf('sarahInputQueue.transition(accountId, id, "COMPLETED")', sendIndex);
    const retryIndex = page.indexOf("const response = await sendWithLocalActions(\n        record.text,");
    const retrySave = page.indexOf("sarahConversationStore.saveDaily(accountId, selectedDate, completedMessages", retryIndex);
    const retryComplete = page.indexOf('sarahInputQueue.transition(accountId, record.id, "COMPLETED")', retryIndex);
    expect(sendIndex).toBeGreaterThan(-1);
    expect(sendSave).toBeGreaterThan(sendIndex);
    expect(sendComplete).toBeGreaterThan(sendSave);
    expect(retryIndex).toBeGreaterThan(-1);
    expect(retrySave).toBeGreaterThan(retryIndex);
    expect(retryComplete).toBeGreaterThan(retrySave);
  });

  it("retains the per-day clear store API without exposing a clear-chat action in the composer", () => {
    expect(store).toContain("async clearDaily(accountId: string, date: string, title: string)");
    expect(page).not.toContain("clearTranscript");
    expect(page).not.toContain("مسح محادثة اليوم");
  });

  it("keeps per-day cross-tab clear notifications scoped to the active date", () => {
    expect(store).toContain('new BroadcastChannel("sarah-conversation-clear")');
    expect(store).toContain("channel?.postMessage({ accountId, generation: nextGeneration, date })");
    expect(page).toContain("subscribeToClear");
    expect(page).toContain("notice.accountId !== accountId");
    expect(page).toContain("notice.date && notice.date !== selectedDate");
    expect(page).toContain("snapshot.generation >= conversationGenerationRef.current");
  });

  it("opens Sarah as a standalone authenticated workspace and exits back to the app home", () => {
    expect(app).toContain('onExit={() => navigate("/app", true)}');
    expect(app).toContain("parseRoute(currentPath).pathname === '/app/sarah'");
    expect(page).toContain("خروج");
    expect(page).not.toContain("خروج من سارة");
    expect(page).toContain("فتح محادثات سارة");
  });

  it("shows only the latest seven daily chats initially and supports expansion", () => {
    expect(page).toContain("dailyConversations.slice(0, 7)");
    expect(page).toContain("إظهار المزيد");
    expect(page).toContain("startTodayConversation");
  });

  it("keeps user and assistant messages with the same task ID uniquely keyed and deduplicates resumed replies", () => {
    expect(page).toContain('`${message.role}-${message.queueId}`');
    expect(page).toContain('queueId: id');
    expect(page).toContain('queueId: pendingAction.id');
    expect(page).toContain('filter((item) => !(item.role === "assistant" && item.queueId === pendingAction.id))');
  });

  it("restores secure BIN prompts only from the latest durable queue state and refreshes after confirmation", () => {
    expect(page).toContain("const rows = await sarahInputQueue.list(activeAccountId)");
    expect(page).toContain("isPendingBinConfirmationRecord(item, activeAccountId)");
    expect(page).toContain("await refreshQueue(accountId, operation)");
    expect(page).toContain('if (current.state === "COMPLETED")');
    expect(page).toContain("canResumeBinConfirmationState(current.state)");
    expect(page).toContain('if (durable.state === "COMPLETED")');
    expect(page).toContain("لم أُرسل رمز BIN ولم أكرر العملية");
    expect(page).toContain("await sarahInputQueue.list(activeAccountId)");
    expect(page).toContain("لم أرسل BIN مرة أخرى ولم أكرر العملية");
    expect(page).not.toContain("const record = pending.find((item) =>");
  });

  it("stores send and reply timestamps and displays them persistently", () => {
    expect(page).toContain("createdAt?: string");
    expect(page).toContain("createdAt: new Date().toISOString()");
    expect(page).toContain("messageTime(message.createdAt)");
    expect(page).toContain("const timeNode = time ? <time");
    expect(page).not.toContain("onTouchStart");
  });

  it("opens conversations at the latest message and scrolls upward for older history", () => {
    expect(page).toContain("flex flex-col gap-3 overflow-y-auto");
    expect(page).toContain("{messages.map((message, index) =>");
    expect(page).toContain("container.scrollTop = container.scrollHeight");
    expect(page).not.toContain("flex-col-reverse");
    expect(page).not.toContain("messages.slice().reverse().map");
    expect(page).not.toContain("scroll-smooth");
  });

  it("uses native text selection and explicit message copy actions instead of swipe-only controls", () => {
    expect(page).not.toContain("onTouchStart");
    expect(page).not.toContain("swipeOffsetRef");
    expect(page).toContain('copyText(message.text, identity)');
    expect(page).toContain("copyConversation");
    expect(page).toContain("ClipboardCopy");
  });

  it("supports in-conversation search and keyboard-friendly message composition", () => {
    expect(page).toContain("jumpToSearchResult");
    expect(page).toContain("messageElementRefs.current[searchMatches[next].id]");
    expect(page).toContain("event.key === \"Enter\" && (event.ctrlKey || event.metaKey)");
    expect(page).toContain("rows={1}");
    expect(page).not.toContain("Enter لسطر جديد");
    expect(page).not.toContain("Ctrl+Enter للإرسال");
  });

  it("keeps Sarah's mark minimal and removes per-reply avatar badges", () => {
    expect(avatar).toContain("sarah-avatar__portrait");
    expect(avatar).not.toContain("sarah-avatar__core");
    expect(page).not.toContain('message.role === "assistant" && <span className="mb-7">');
    expect(page).toContain('<SarahAvatar state={voicePresenceState} size="md" />');
  });

  it("shows the floating launcher only after exiting Sarah and supports center-drop dismissal", () => {
    expect(app).toContain("SarahFloatingAssistant");
    expect(floating).toContain("const [visible, setVisible] = useState(false)");
    expect(floating).toContain('previousPath === "/app/sarah"');
    expect(floating).toContain("distanceToCenter <= DROP_RADIUS");
    expect(floating).toContain("sarah-floating-assistant__trigger--dismiss");
    expect(page).not.toContain("<SarahFloatingAssistant");
  });

  it("renders rich safe message content and keeps Sarah's new workspace identity", () => {
    expect(page).toContain('<SarahMessageContent text={message.text} />');
    expect(page).toContain("SarahAvatar state={voicePresenceState}");
    expect(page).toContain('locale === "en" ? "Sarah" : "سارة"');
    expect(page).toContain("مساعدتك الشخصية");
    expect(page).not.toContain("مساعد نقطة الشحن — Gemini");
  });
});
