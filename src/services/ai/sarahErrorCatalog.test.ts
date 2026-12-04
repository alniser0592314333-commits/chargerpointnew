import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { resolveSarahError, SARAH_ERROR_MESSAGES } from "./sarahErrorCatalog";

describe("Sarah error contract", () => {
  it("has a safe client message for every literal error code emitted by the Edge Function", () => {
    const source = readFileSync("supabase/functions/sarah-ai-chat/index.ts", "utf8");
    const codes = new Set<string>();

    for (const match of source.matchAll(/error:\s*"([A-Z][A-Z0-9_]+)"/g)) codes.add(match[1]);
    for (const match of source.matchAll(/return\s+"([A-Z][A-Z0-9_]+)"/g)) codes.add(match[1]);

    const missing = [...codes].filter((code) => !SARAH_ERROR_MESSAGES[code]);
    expect(missing).toEqual([]);
  });

  it("classifies the fresh-read failure as an unverified task outcome, not a generic retry", () => {
    const result = resolveSarahError("FRESH_DATABASE_READ_NOT_VERIFIED");
    expect(result.category).toBe("DATA_INTEGRITY");
    expect(result.executionOutcome).toBe("UNKNOWN");
    expect(result.retryable).toBe(false);
    expect(result.message).toContain("قراءة البيانات");
  });

  it("classifies missing fresh database evidence as a non-retryable integrity failure", () => {
    const result = resolveSarahError("AI_FRESH_DATABASE_READ_REQUIRED");
    expect(result.category).toBe("DATA_INTEGRITY");
    expect(result.executionOutcome).toBe("UNKNOWN");
    expect(result.retryable).toBe(false);
    expect(result.message).toContain("قراءة البيانات المطلوبة");
    expect(result.message).toContain("لم تعرض أسماء");
  });

  it("classifies an unverified audit continuation as unknown and fail-closed", () => {
    const result = resolveSarahError("AI_AUDIT_CONTINUATION_NOT_VERIFIED");
    expect(result.category).toBe("DATA_INTEGRITY");
    expect(result.executionOutcome).toBe("UNKNOWN");
    expect(result.retryable).toBe(false);
    expect(result.message).toContain("تدقيق توزيع الدفعات");
  });

  it("classifies prior financial outcome verification as read-only and fail-closed", () => {
    const readOnly = resolveSarahError("AI_TASK_HISTORY_READ_ONLY");
    expect(readOnly.executionOutcome).toBe("NOT_EXECUTED");
    expect(readOnly.category).toBe("DATA_INTEGRITY");
    expect(readOnly.message).toContain("لم تُنفذ أي عملية جديدة");
    const unverified = resolveSarahError("AI_FINANCIAL_STATUS_NOT_VERIFIED");
    expect(unverified.executionOutcome).toBe("UNKNOWN");
    expect(unverified.retryable).toBe(false);
    expect(unverified.message).toContain("السجل المالي الحالي");
  });

  it("treats BIN preflight outages as safely unexecuted and retryable", () => {
    const result = resolveSarahError("BIN_VERIFICATION_UNAVAILABLE");
    expect(result.category).toBe("SECURITY_CONFIRMATION");
    expect(result.executionOutcome).toBe("NOT_EXECUTED");
    expect(result.retryable).toBe(true);
    expect(result.message).toContain("لم تُنفذ العملية");
  });

  it("distinguishes a confirmed mutation from an interrupted final response", () => {
    const result = resolveSarahError("AI_TASK_INTERRUPTED_AFTER_CONFIRMED_ACTION");
    expect(result.executionOutcome).toBe("CONFIRMED_SUCCEEDED");
    expect(result.retryable).toBe(true);
    expect(result.nextAction).toContain("لا تعِد");
  });

  it("does not hide an unknown server code behind an unclassified generic message", () => {
    const result = resolveSarahError("SARAH_NEW_INTERNAL_CONDITION");
    expect(result.code).toBe("SARAH_NEW_INTERNAL_CONDITION");
    expect(result.executionOutcome).toBe("UNKNOWN");
    expect(result.message).toContain("SARAH_NEW_INTERNAL_CONDITION");
    expect(result.nextAction).toContain("لا تعِد العملية");
  });

  it("normalizes malformed error values without exposing arbitrary text", () => {
    const result = resolveSarahError("raw SQL error with secret value");
    expect(result.code).toBe("UNKNOWN_SERVER_ERROR");
    expect(result.message).not.toContain("secret value");
  });
});
