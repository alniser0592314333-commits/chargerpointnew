import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync("supabase/functions/sarah-ai-chat/index.ts", "utf8");
const taskStateSource = readFileSync("supabase/functions/sarah-ai-chat/taskState.ts", "utf8");

describe("Sarah durable task completion contract", () => {
  it("keeps a multi-step task running after secure confirmation so the client can resume it", () => {
    const confirmationStart = source.indexOf("if (confirmationInput)");
    const confirmationEnd = source.indexOf("const gazaDateParts", confirmationStart);
    const confirmationPath = source.slice(confirmationStart, confirmationEnd);

    expect(confirmationStart).toBeGreaterThanOrEqual(0);
    expect(confirmationPath).toContain('await checkpointTask("RUNNING", confirmedContinuationState)');
    expect(confirmationPath).toContain("confirmationApplied: true");
    expect(confirmationPath).toContain("continuationRequired: true");
    expect(confirmationPath).not.toContain('await checkpointTask("COMPLETED"');
    expect(confirmationPath).not.toContain('executionOutcome: "EXECUTION_RESULTS_CONFIRMED"');
  });

  it("persists a compact step ledger on confirmed and normal completion paths", () => {
    const confirmationStart = source.indexOf("if (confirmationInput)");
    const confirmationEnd = source.indexOf("const gazaDateParts", confirmationStart);
    const confirmationPath = source.slice(confirmationStart, confirmationEnd);
    const normalCompletion = source.slice(source.lastIndexOf('await checkpointTask("COMPLETED"'));

    expect(confirmationPath).toContain("readStepLedger(),");
    expect(taskStateSource).toContain("stepLedger: [...stepLedger].slice(-100)");
    expect(normalCompletion).toContain("stepLedger: readStepLedger()");
    expect(normalCompletion).toContain("executionOutcome: executionOutcomeCode");
  });

  it("does not persist raw tool results in the confirmed-actions summary", () => {
    const start = taskStateSource.indexOf("confirmedActions: [...existingActions");
    const end = taskStateSource.indexOf("].slice(-100)", start);
    const summary = taskStateSource.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(summary).toContain('outcome: capabilityName === "send_sms" ? "client_reported" : "rpc_confirmed"');
    expect(summary).not.toContain("result: result");
  });

  it("records a stable step ID before execution and persists pending chunk steps", () => {
    expect(source).toContain("const stepId = await deriveActionRequestId(requestedCall.name, requestedCall.args)");
    expect(source).toContain("requestedCalls[requestedCall.index].stepId = stepId");
    expect(source).toContain('appendStepOutcome(pendingStepId, pendingCall.name, "pending")');
  });

  it("checks argument-specific permissions before invoking a capability", () => {
    expect(source).toContain("requiredArgumentPermissions(toolName, args)");
    expect(source).toContain("missing_permission_count: missingArgumentPermissions.length");
    expect(source).toContain("executed: false");
  });

  it("uses a resumable local-sync handoff and never re-executes the saved request call", () => {
    expect(source).toContain('requestedCall.name === "request_manual_sync"');
    expect(source).toContain('phase: "LOCAL_SYNC_HANDOFF"');
    expect(source).toContain('error: "LOCAL_SYNC_REQUIRED"');
    expect(source).toContain('localSyncActionResult?.action === "manual_sync"');
    expect(source).toContain('else if (localSyncActionResult?.action === "manual_sync")');
    expect(source).toContain('existingResults[String(syncCallIndex)]');
    expect(source).toContain('syncSucceeded ? "unknown" : "failed"');
    expect(source).toContain('step.reasonCode === "CLIENT_REPORTED_SYNC_RESULT"');
  });

  it("never equates local SMS submission with recipient delivery", () => {
    expect(source).toContain('deliveryVerified: false');
    expect(source).toContain('"CLIENT_REPORTED_SMS_RESULT"');
    expect(source).toContain("لا يثبت وصولها إلى هاتف المستلم");
  });

  it("uses one deterministic classifier for execution success and partial progress", () => {
    expect(source).toContain("const status = classifySarahStepResult(value");
    expect(source).toContain("const stepStatus = classifySarahStepResult(execution.result");
    expect(source).toContain("const succeeded = stepStatus === \"succeeded\"");
  });
});


describe("Sarah financial audit continuation fail-closed contract", () => {
  it("refuses to finalize a truncated-audit continuation without a successful fresh database audit", () => {
    expect(source).toContain("isSarahPaymentAuditContinuation(");
    expect(source).toContain("MANDATORY PAYMENT-AUDIT CONTINUATION");
    expect(source).toContain('!executedCapabilityNames.has("audit_customer_payment_allocations")');
    expect(source).toContain('!successfulCapabilityNames.has("audit_customer_payment_allocations")');
    expect(source).toContain("verifiedGlobalPaymentAudit.findings_truncated === true");
    expect(source).toContain('item.customer_filter === "ALL_ACTIVE" && item.ok === true');
    expect(source).toContain("verifiedGlobalPaymentAudit.customers_scanned");
    expect(source).toContain('error: "AI_AUDIT_CONTINUATION_NOT_VERIFIED"');
    expect(source).toContain("buildVerifiedPaymentAuditAnswer(paymentAuditEvidence)");
  });
});
