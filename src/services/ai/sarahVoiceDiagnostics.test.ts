import { describe, expect, it } from "vitest";
import { diagnoseSarahVoiceError, sarahVoiceErrorMessage } from "./sarahVoiceDiagnostics";

describe("Sarah voice diagnostics", () => {
  it("distinguishes abnormal websocket closure from a confirmed network outage", () => {
    const result = diagnoseSarahVoiceError({ code: 1006, reason: "abnormal closure" });
    expect(result.code).toBe("VOICE_WEBSOCKET_HANDSHAKE_FAILED");
    expect(result.closeCode).toBe(1006);
  });

  it("distinguishes microphone permission errors", () => {
    expect(diagnoseSarahVoiceError(new DOMException("denied", "NotAllowedError")).code)
      .toBe("MICROPHONE_PERMISSION_DENIED");
  });

  it("redacts credentials from diagnostic details", () => {
    const result = diagnoseSarahVoiceError(new Error("authorization: Bearer abc.def.ghi api_key=AIza123456789012345678901234567890"));
    expect(result.detail).not.toContain("abc.def.ghi");
    expect(result.detail).not.toContain("AIza123456789012345678901234567890");
  });

  it("classifies the Live API websocket handshake failure separately from internet loss", () => {
    const result = diagnoseSarahVoiceError({ code: 1006, reason: "abnormal closure" });
    expect(result.code).toBe("VOICE_WEBSOCKET_HANDSHAKE_FAILED");
    expect(sarahVoiceErrorMessage(result)).toContain("WebSocket");
  });

  it("preserves provider HTTP status and distinguishes expired auth sessions", () => {
    expect(diagnoseSarahVoiceError({ code: "LIVE_TOKEN_UNAVAILABLE", status: 503 }).code)
      .toBe("VOICE_PROVIDER_UNAVAILABLE");
    expect(diagnoseSarahVoiceError({ code: "AUTH_SESSION_REQUIRED", status: 401 }).code)
      .toBe("VOICE_SESSION_REJECTED");
  });

  it("returns localized user-facing explanations", () => {
    const result = diagnoseSarahVoiceError({ code: 1006 });
    expect(sarahVoiceErrorMessage(result)).toContain("الشبكة");
    expect(sarahVoiceErrorMessage(result, true)).toContain("network");
  });
});
