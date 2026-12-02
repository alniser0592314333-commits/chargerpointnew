import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const gateway = readFileSync("supabase/functions/sarah-ai-chat/index.ts", "utf8");
const page = readFileSync("src/components/pages/SarahChatPage.tsx", "utf8");
const taskState = readFileSync("supabase/functions/sarah-ai-chat/taskState.ts", "utf8");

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

  it("shows the actual retry count without claiming a three-attempt limit", () => {
    expect(page).toContain('" — المحاولة " + progress.providerRetryCount');
    expect(page).not.toContain('progress.providerRetryCount + "/3"');
  });
});
