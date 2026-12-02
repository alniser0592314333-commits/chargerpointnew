import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const gateway = readFileSync("supabase/functions/sarah-ai-chat/index.ts", "utf8");
const page = readFileSync("src/components/pages/SarahChatPage.tsx", "utf8");
const taskState = readFileSync("supabase/functions/sarah-ai-chat/taskState.ts", "utf8");
const checkpointMigration = readFileSync("supabase/migrations/20261127296000_sarah_ai_durable_task_checkpoints.sql", "utf8");

describe("Sarah durable provider retry contract", () => {
  it("does not convert a retry counter into a terminal task failure", () => {
    expect(gateway).toContain("nextSarahRetryCount(taskState.providerRetryCount)");
    expect(gateway).not.toContain("if (retries <= 3)");
    expect(gateway).not.toContain('markTaskFailed("AI_REQUEST_TIMEOUT")');
    expect(gateway).not.toContain('markTaskFailed("AI_TASK_INTERRUPTED_RETRY_LIMIT")');
  });

  it("persists transient provider failures as resumable task checkpoints", () => {
    expect(gateway).toContain('phase: "PROVIDER_RETRY"');
    expect(gateway).toContain("return pendingTaskResponse(providerRetryDelayMs(retries))");
    expect(taskState).toContain("export function nextSarahRetryCount");
    expect(taskState).toContain("Math.min(Number.MAX_SAFE_INTEGER, current + 1)");
  });

  it("keeps the client task poll alive until the durable server task completes", () => {
    expect(page).toContain("while (response.taskPending)");
    expect(page).toContain("response.retryAfterMs || 900");
    expect(page).toContain("correlationId,\n        undefined,\n        continuationContext,\n        undefined,\n        true,");
    expect(page).not.toMatch(/taskPending[\\s\\S]{0,500}retryCount\\s*>?=\\s*3/);
  });

  it("does not treat a transient provider retry as a failed queue item", () => {
    expect(page).toContain('taskStatus === "FAILED"');
    expect(page).toContain('taskStatus === "COMPLETED"');
    expect(page).toContain('taskStatus === "WAITING_CONFIRMATION"');
    expect(page).toContain('taskStatus === "RUNNING"');
  });

  it("keeps resumable checkpoints for seven days and renews retention on progress", () => {
    expect(checkpointMigration).toContain("expires_at timestamptz NOT NULL DEFAULT (now() + interval '7 days')");
    expect(checkpointMigration).toContain("expires_at = now() + interval '7 days'");
    expect(checkpointMigration).toContain("AND expires_at > now()");
  });

  it("shows the actual retry count without claiming a three-attempt limit", () => {
    expect(page).not.toContain('progress.providerRetryCount + "/3"');
    expect(page).not.toContain('" — المحاولة "');
  });
});
