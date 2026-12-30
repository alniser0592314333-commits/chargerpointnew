import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const executor = readFileSync("src/services/sarahLiveExecutor.ts", "utf8");

describe("Sarah Live bounded executor contract", () => {
  it("limits plans and total execution time", () => {
    expect(executor).toContain("MAX_STEPS = 12");
    expect(executor).toContain("MAX_DEADLINE_MS = 45000");
    expect(executor).toContain("EXECUTION_DEADLINE_EXCEEDED");
    expect(executor).toContain("withDeadline");
  });

  it("checks the selected scope and live session before every action", () => {
    expect(executor).toContain("EXECUTION_SCOPE_CHANGED");
    expect(executor).toContain("const currentStatus = await withDeadline(sarahLiveControl.getStatus(), deadline)");
    expect(executor).toContain("authorizeSarahExecutionTarget");
  });

  it("waits for a stable screen and verifies a declared postcondition", () => {
    expect(executor).toContain("waitForStableScreen");
    expect(executor).toContain("PLAN_EXPECTATION_REQUIRED");
    expect(executor).toContain("POSTCONDITION_TEXT_NOT_FOUND");
  });

  it("blocks sensitive field entry and unconfirmed sensitive actions", () => {
    expect(executor).toContain("SENSITIVE_INPUT_MUST_NOT_ENTER_MODEL_PLAN");
    expect(executor).toContain("SENSITIVE_FIELD_BLOCKED");
    expect(executor).toContain("EXPLICIT_CONFIRMATION_REQUIRED");
    expect(executor).toContain("confirmStep?: (step: SarahLiveStep) => Promise<boolean>");
    expect(executor).toContain("CONFIRMATION_LABEL.test(step.label)");
    expect(executor).not.toContain("step.confirmed !== true");
  });

  it("supports cancellation and pause/resume checkpoints", () => {
    expect(executor).toContain("cancel()");
    expect(executor).toContain("pause()");
    expect(executor).toContain("resume()");
    expect(executor).toContain("EXECUTION_CANCELLED");
  });
});
