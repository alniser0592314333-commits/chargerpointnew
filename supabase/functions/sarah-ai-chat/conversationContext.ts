export type SarahConversationMessage = {
  role: "user" | "assistant";
  text: string;
};

export type SarahConversationContextOptions = {
  maxMessages?: number;
  maxContextChars?: number;
};

const DEFAULT_MAX_MESSAGES = 12;
const DEFAULT_MAX_CONTEXT_CHARS = 18_000;

/**
 * Build bounded conversational context for semantic reference resolution.
 * This context is untrusted and may be stale; server policy and fresh database
 * reads remain authoritative for identity, permissions, and application facts.
 */
export function buildSarahConversationContext(
  history: readonly SarahConversationMessage[],
  currentRequest: string,
  options: SarahConversationContextOptions = {},
): string {
  const maxMessages = Number.isInteger(options.maxMessages) && Number(options.maxMessages) > 0
    ? Math.min(Number(options.maxMessages), 20)
    : DEFAULT_MAX_MESSAGES;
  const maxContextChars = Number.isInteger(options.maxContextChars) && Number(options.maxContextChars) > 0
    ? Math.min(Number(options.maxContextChars), 24_000)
    : DEFAULT_MAX_CONTEXT_CHARS;

  const selected = history.slice(-maxMessages);
  const lines: string[] = [];
  let remaining = maxContextChars;
  for (const message of selected) {
    if (remaining <= 0) break;
    const label = message.role === "assistant" ? "Sarah" : "User";
    const prefix = label + ": ";
    const text = message.text.slice(0, Math.max(0, remaining - prefix.length));
    if (!text) continue;
    lines.push(prefix + text);
    remaining -= prefix.length + text.length + 1;
  }

  if (lines.length === 0) return currentRequest;
  return [
    "Recent conversation context (for reference only; it may be stale or incomplete):",
    lines.join("\n"),
    "Current user request (the only task to execute in this turn):",
    currentRequest,
  ].join("\n\n");
}
