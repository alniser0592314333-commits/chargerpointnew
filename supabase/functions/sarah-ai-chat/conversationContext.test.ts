import { describe, expect, it } from "vitest";
import { buildSarahConversationContext } from "./conversationContext";

describe("Sarah conversational context", () => {
  it("preserves recent user and assistant turns for natural reference resolution", () => {
    const result = buildSarahConversationContext([
      { role: "user", text: "افحص حساب أحمد" },
      { role: "assistant", text: "وجدت حساب أحمد" },
      { role: "user", text: "طيب شوف طلباته كمان" },
    ], "كمّل وشوف إذا عليه دين");

    expect(result).toContain("User: افحص حساب أحمد");
    expect(result).toContain("Sarah: وجدت حساب أحمد");
    expect(result).toContain("User: طيب شوف طلباته كمان");
    expect(result).toContain("Current user request (the only task to execute in this turn):");
    expect(result.endsWith("كمّل وشوف إذا عليه دين")).toBe(true);
  });

  it("does not include old turns beyond the configured message window", () => {
    const history = Array.from({ length: 5 }, (_, index) => ({
      role: "user" as const,
      text: "message-" + index,
    }));
    const result = buildSarahConversationContext(history, "current", { maxMessages: 2 });

    expect(result).not.toContain("message-0");
    expect(result).not.toContain("message-2");
    expect(result).toContain("message-3");
    expect(result).toContain("message-4");
  });

  it("bounds conversational history without truncating the current request", () => {
    const result = buildSarahConversationContext([
      { role: "user", text: "x".repeat(5000) },
      { role: "assistant", text: "y".repeat(5000) },
    ], "الطلب الحالي كامل", { maxContextChars: 100 });

    expect(result.length).toBeLessThan(400);
    expect(result.endsWith("الطلب الحالي كامل")).toBe(true);
  });

  it("returns only the current request when no history exists", () => {
    expect(buildSarahConversationContext([], "مرحبا")).toBe("مرحبا");
  });
});
