import { describe, expect, it } from "vitest";
import { authorizeSarahExecutionTarget } from "../application/ai/sarahExecutionScope";

const granted = {
  accessibilityEnabled: true,
  controlSessionActive: true,
  mediaProjectionActive: true,
};

describe("Sarah execution scope policy", () => {
  it("allows app capabilities in app-only mode", () => {
    expect(authorizeSarahExecutionTarget({
      selectedScope: "APP_ONLY",
      target: "APP_CAPABILITY",
      device: { accessibilityEnabled: false, controlSessionActive: false, mediaProjectionActive: false },
    })).toMatchObject({ allowed: true, scope: "APP_ONLY" });
  });

  it("blocks Android-wide actions in app-only mode even when device permissions exist", () => {
    expect(authorizeSarahExecutionTarget({
      selectedScope: "APP_ONLY",
      target: "ANDROID_DEVICE",
      device: granted,
    })).toMatchObject({ allowed: false, reason: "DEVICE_SCOPE_NOT_SELECTED" });
  });

  it("allows app UI automation in APP_ONLY only with an active Accessibility session", () => {
    expect(authorizeSarahExecutionTarget({
      selectedScope: "APP_ONLY",
      target: "APP_UI",
      device: granted,
    })).toMatchObject({ allowed: true, scope: "APP_ONLY" });
    expect(authorizeSarahExecutionTarget({
      selectedScope: "APP_ONLY",
      target: "APP_UI",
      device: { ...granted, controlSessionActive: false },
    })).toMatchObject({ allowed: false, reason: "DEVICE_CONTROL_SESSION_NOT_ACTIVE" });
  });

  it("requires Accessibility permission for device-wide control", () => {
    expect(authorizeSarahExecutionTarget({
      selectedScope: "DEVICE_WIDE",
      target: "ANDROID_DEVICE",
      device: { ...granted, accessibilityEnabled: false },
    })).toMatchObject({ allowed: false, reason: "ACCESSIBILITY_PERMISSION_REQUIRED" });
  });

  it("requires an active user-started control session", () => {
    expect(authorizeSarahExecutionTarget({
      selectedScope: "DEVICE_WIDE",
      target: "ANDROID_DEVICE",
      device: { ...granted, controlSessionActive: false },
    })).toMatchObject({ allowed: false, reason: "DEVICE_CONTROL_SESSION_NOT_ACTIVE" });
  });

  it("requires active MediaProjection only for actions that need screen capture", () => {
    expect(authorizeSarahExecutionTarget({
      selectedScope: "DEVICE_WIDE",
      target: "ANDROID_DEVICE",
      device: { ...granted, mediaProjectionActive: false },
    })).toMatchObject({ allowed: true });
    expect(authorizeSarahExecutionTarget({
      selectedScope: "DEVICE_WIDE",
      target: "ANDROID_DEVICE",
      device: { ...granted, mediaProjectionActive: false },
      requiresScreenCapture: true,
    })).toMatchObject({ allowed: false, reason: "SCREEN_CAPTURE_CONSENT_REQUIRED" });
  });

  it("does not let app-only mode be widened by a screen-capture request", () => {
    expect(authorizeSarahExecutionTarget({
      selectedScope: "APP_ONLY",
      target: "ANDROID_DEVICE",
      device: granted,
      requiresScreenCapture: true,
    })).toMatchObject({ allowed: false, reason: "DEVICE_SCOPE_NOT_SELECTED" });
  });
});
