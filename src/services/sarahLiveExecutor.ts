import {
  authorizeSarahExecutionTarget,
  type SarahExecutionScope,
} from "../application/ai/sarahExecutionScope";
import { sarahLiveControl, type SarahLiveObservation } from "./sarahLiveControl";

type ExpectedScreenState = {
  packageName?: string;
  containsText?: string;
  notContainsText?: string;
  mustChange?: boolean;
};

type SarahLiveStepBase = {
  id: string;
  expected: ExpectedScreenState;
  requiresConfirmation?: boolean;
};

export type SarahLiveStep =
  | (SarahLiveStepBase & { kind: "tapText"; label: string })
  | (SarahLiveStepBase & { kind: "typeText"; text: string; sensitive: boolean })
  | (SarahLiveStepBase & { kind: "scroll"; direction: "forward" | "backward" })
  | (SarahLiveStepBase & { kind: "navigate"; action: "BACK" | "HOME" | "RECENTS" });

export type SarahLivePlan = {
  scope: SarahExecutionScope;
  steps: SarahLiveStep[];
  maxDurationMs?: number;
};

export type SarahLiveExecutionEvent = {
  phase: "started" | "step_started" | "step_verified" | "paused" | "stopped" | "completed" | "failed";
  stepId?: string;
  message: string;
};

const MAX_STEPS = 12;
const DEFAULT_DEADLINE_MS = 20000;
const MAX_DEADLINE_MS = 45000;
const STABILITY_TIMEOUT_MS = 4000;
const STABILITY_INTERVAL_MS = 250;
const CONFIRMATION_LABEL = /(?:delete|remove|send|submit|pay|payment|purchase|transfer|approve|reject|confirm|حذف|إرسال|ارسال|دفع|شراء|تحويل|موافقة|رفض|تأكيد|تاكيد|مسح|نهائي)/i;
const SENSITIVE_FIELD_PATTERN = /(?:password|passwd|passcode|otp|one.?time|verification.?code|pin|bin|secret|token|recovery.?code|كلمة.?المرور|رمز.?التحقق|رمز.?الدخول|الرقم.?السري|رمز.?الاستعادة|بن|كود.?التفعيل)/i;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const withDeadline = async <T>(operation: Promise<T>, deadline: number): Promise<T> => {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("EXECUTION_DEADLINE_EXCEEDED");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("EXECUTION_DEADLINE_EXCEEDED")), remaining);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const fingerprint = (observation: SarahLiveObservation): string => JSON.stringify({
  packageName: observation.packageName,
  elements: observation.elements.map((item) => [
    item.className, item.text, item.description, item.viewId,
    item.clickable, item.editable, item.enabled, item.focused, item.bounds,
  ]),
});

const assertExpectedState = (observation: SarahLiveObservation, expected: ExpectedScreenState, beforeFingerprint: string) => {
  if (!expected || (!expected.packageName && !expected.containsText && !expected.notContainsText)) {
    throw new Error("PLAN_EXPECTATION_REQUIRED");
  }
  if (expected.mustChange && fingerprint(observation) === beforeFingerprint) {
    throw new Error("POSTCONDITION_SCREEN_UNCHANGED");
  }
  if (expected.packageName && observation.packageName !== expected.packageName) {
    throw new Error("POSTCONDITION_PACKAGE_MISMATCH");
  }
  const visibleText = observation.elements
    .filter((item) => !item.password)
    .map((item) => [item.text, item.description].join(" "))
    .join(" ");
  if (expected.containsText && !visibleText.includes(expected.containsText)) {
    throw new Error("POSTCONDITION_TEXT_NOT_FOUND");
  }
  if (expected.notContainsText && visibleText.includes(expected.notContainsText)) {
    throw new Error("POSTCONDITION_FORBIDDEN_TEXT_FOUND");
  }
};

export class SarahLiveExecutor {
  private cancelled = false;
  private paused = false;
  private running = false;

  cancel() {
    this.cancelled = true;
    this.paused = false;
  }

  pause() {
    if (this.running) this.paused = true;
  }

  resume() {
    this.paused = false;
  }

  private async checkpoint(deadline: number) {
    while (this.paused && !this.cancelled) {
      if (Date.now() >= deadline) throw new Error("EXECUTION_DEADLINE_EXCEEDED");
      await wait(100);
    }
    if (this.cancelled) throw new Error("EXECUTION_CANCELLED");
    if (Date.now() >= deadline) throw new Error("EXECUTION_DEADLINE_EXCEEDED");
  }

  private async waitForStableScreen(deadline: number): Promise<SarahLiveObservation> {
    const until = Math.min(deadline, Date.now() + STABILITY_TIMEOUT_MS);
    let previous = "";
    let stableCount = 0;
    while (Date.now() < until) {
      await this.checkpoint(deadline);
      const current = await withDeadline(sarahLiveControl.observeScreen(), deadline);
      const next = fingerprint(current);
      stableCount = next === previous ? stableCount + 1 : 0;
      if (stableCount >= 2) return current;
      previous = next;
      await wait(STABILITY_INTERVAL_MS);
    }
    throw new Error("SCREEN_DID_NOT_STABILIZE");
  }

  async execute(
    plan: SarahLivePlan,
    onEvent?: (event: SarahLiveExecutionEvent) => void,
    confirmStep?: (step: SarahLiveStep) => Promise<boolean>,
  ): Promise<void> {
    if (this.running) throw new Error("EXECUTION_ALREADY_RUNNING");
    if (!sarahLiveControl.isNative()) throw new Error("NATIVE_CONTROL_UNAVAILABLE");
    if (!Array.isArray(plan.steps) || plan.steps.length < 1 || plan.steps.length > MAX_STEPS) {
      throw new Error("PLAN_STEP_LIMIT");
    }
    this.cancelled = false;
    this.paused = false;
    this.running = true;
    const maxDuration = Math.min(Math.max(plan.maxDurationMs ?? DEFAULT_DEADLINE_MS, 1000), MAX_DEADLINE_MS);
    const deadline = Date.now() + maxDuration;
    const emit = (event: SarahLiveExecutionEvent) => onEvent?.(event);

    try {
      const status = await sarahLiveControl.getStatus();
      const initialDecision = authorizeSarahExecutionTarget({
        selectedScope: plan.scope,
        target: plan.scope === "APP_ONLY" ? "APP_UI" : "ANDROID_DEVICE",
        device: {
          accessibilityEnabled: status.accessibilityEnabled,
          controlSessionActive: status.sessionActive,
          mediaProjectionActive: false,
        },
      });
      if (!initialDecision.allowed) throw new Error(initialDecision.reason);
      emit({ phase: "started", message: "Sarah Live execution started." });

      for (const step of plan.steps) {
        await this.checkpoint(deadline);
        const confirmationRequired = step.requiresConfirmation === true ||
          (step.kind === "tapText" && CONFIRMATION_LABEL.test(step.label));
        if (confirmationRequired && (!confirmStep || !(await confirmStep(step)))) {
          throw new Error("EXPLICIT_CONFIRMATION_REQUIRED");
        }
        if (step.kind === "typeText" && step.sensitive) {
          throw new Error("SENSITIVE_INPUT_MUST_NOT_ENTER_MODEL_PLAN");
        }

        const currentStatus = await withDeadline(sarahLiveControl.getStatus(), deadline);
        const before = await withDeadline(sarahLiveControl.observeScreen(), deadline);
        if (before.scope !== plan.scope) throw new Error("EXECUTION_SCOPE_CHANGED");
        if (step.kind === "typeText" && before.elements.some((item) =>
          item.focused && (item.password || SENSITIVE_FIELD_PATTERN.test(
            [item.className, item.description, item.viewId].join(" "),
          ))
        )) {
          throw new Error("SENSITIVE_FIELD_BLOCKED");
        }
        const decision = authorizeSarahExecutionTarget({
          selectedScope: plan.scope,
          target: plan.scope === "APP_ONLY" ? "APP_UI" : "ANDROID_DEVICE",
          device: {
            accessibilityEnabled: currentStatus.accessibilityEnabled,
            controlSessionActive: currentStatus.sessionActive,
            mediaProjectionActive: false,
          },
        });
        if (!decision.allowed) throw new Error(decision.reason);
        emit({ phase: "step_started", stepId: step.id, message: "Executing one verified UI action." });

        switch (step.kind) {
          case "tapText":
            await withDeadline(sarahLiveControl.tapText(step.label), deadline);
            break;
          case "typeText":
            await withDeadline(sarahLiveControl.typeText(step.text), deadline);
            break;
          case "scroll":
            await withDeadline(sarahLiveControl.scroll(step.direction), deadline);
            break;
          case "navigate":
            await withDeadline(sarahLiveControl.navigate(step.action), deadline);
            break;
        }

        const after = await this.waitForStableScreen(deadline);
        assertExpectedState(after, step.expected, fingerprint(before));
        emit({ phase: "step_verified", stepId: step.id, message: "The expected screen state was verified." });
      }
      emit({ phase: "completed", message: "All planned steps were verified." });
    } catch (error) {
      const message = error instanceof Error ? error.message : "UNKNOWN_EXECUTION_FAILURE";
      emit({
        phase: this.cancelled ? "stopped" : "failed",
        message,
      });
      if (message === "EXECUTION_DEADLINE_EXCEEDED") {
        void sarahLiveControl.stopSession().catch(() => undefined);
      }
      throw error;
    } finally {
      this.running = false;
      this.paused = false;
    }
  }
}

export const sarahLiveExecutor = new SarahLiveExecutor();
