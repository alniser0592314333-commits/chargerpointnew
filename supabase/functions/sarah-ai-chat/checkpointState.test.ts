import { describe, expect, it } from "vitest";
import { sanitizeSarahCheckpointState } from "./checkpointState";

describe("Sarah durable checkpoint sanitization", () => {
  it("removes forbidden secrets recursively without changing ordinary task data", () => {
    const input = {
      phase: "EXECUTING_TOOLS",
      currentCandidate: {
        content: {
          parts: [{ functionCall: { name: "record_payment", args: { amount_minor: 1000, bin: "123456" } } }],
        },
      },
      resultsByIndex: {
        "0": { ok: true, customer_name: "Example", nested: { api_key: "do-not-store", count: 2 } },
      },
      provider: { apiKey: "also-do-not-store", model: "gemini-3.5-flash-lite" },
    };

    const result = sanitizeSarahCheckpointState(input);

    expect(result.removedSensitiveKeyCount).toBe(3);
    expect(result.state).toEqual({
      phase: "EXECUTING_TOOLS",
      currentCandidate: {
        content: {
          parts: [{ functionCall: { name: "record_payment", args: { amount_minor: 1000 } } }],
        },
      },
      resultsByIndex: {
        "0": { ok: true, customer_name: "Example", nested: { count: 2 } },
      },
      provider: { model: "gemini-3.5-flash-lite" },
    });
    expect(input.currentCandidate.content.parts[0].functionCall.args.bin).toBe("123456");
  });

  it("handles arrays, nulls and empty task state", () => {
    expect(sanitizeSarahCheckpointState({ steps: [null, { PIN: "secret", status: "done" }] })).toEqual({
      state: { steps: [null, { status: "done" }] },
      removedSensitiveKeyCount: 1,
    });
    expect(sanitizeSarahCheckpointState({})).toEqual({ state: {}, removedSensitiveKeyCount: 0 });
  });
});
