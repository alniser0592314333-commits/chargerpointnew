export type SarahExecutionScope = "APP_ONLY" | "DEVICE_WIDE";
export type SarahExecutionTarget = "APP_CAPABILITY" | "APP_UI" | "ANDROID_DEVICE";

export type SarahDevicePermissionState = {
  accessibilityEnabled: boolean;
  controlSessionActive: boolean;
  mediaProjectionActive: boolean;
};

export type SarahExecutionDecision =
  | { allowed: true; scope: SarahExecutionScope; target: SarahExecutionTarget }
  | {
      allowed: false;
      scope: SarahExecutionScope;
      target: SarahExecutionTarget;
      reason:
        | "DEVICE_SCOPE_NOT_SELECTED"
        | "ACCESSIBILITY_PERMISSION_REQUIRED"
        | "DEVICE_CONTROL_SESSION_NOT_ACTIVE"
        | "SCREEN_CAPTURE_CONSENT_REQUIRED";
    };

/**
 * Pure policy gate shared by Sarah's planner and native adapter.
 *
 * APP_ONLY is deliberately the default. A model-generated plan cannot widen
 * the user's selected scope, and a device-wide request is not executable
 * merely because Accessibility was enabled at some earlier time.
 */
export function authorizeSarahExecutionTarget(input: {
  selectedScope: SarahExecutionScope;
  target: SarahExecutionTarget;
  device: SarahDevicePermissionState;
  requiresScreenCapture?: boolean;
}): SarahExecutionDecision {
  const { selectedScope, target, device, requiresScreenCapture = false } = input;

  if (target === "APP_CAPABILITY") {
    return { allowed: true, scope: selectedScope, target };
  }

  if (target === "ANDROID_DEVICE" && selectedScope !== "DEVICE_WIDE") {
    return {
      allowed: false,
      scope: selectedScope,
      target,
      reason: "DEVICE_SCOPE_NOT_SELECTED",
    };
  }

  if (!device.accessibilityEnabled) {
    return {
      allowed: false,
      scope: selectedScope,
      target,
      reason: "ACCESSIBILITY_PERMISSION_REQUIRED",
    };
  }

  if (!device.controlSessionActive) {
    return {
      allowed: false,
      scope: selectedScope,
      target,
      reason: "DEVICE_CONTROL_SESSION_NOT_ACTIVE",
    };
  }

  if (requiresScreenCapture && !device.mediaProjectionActive) {
    return {
      allowed: false,
      scope: selectedScope,
      target,
      reason: "SCREEN_CAPTURE_CONSENT_REQUIRED",
    };
  }

  return { allowed: true, scope: selectedScope, target };
}
