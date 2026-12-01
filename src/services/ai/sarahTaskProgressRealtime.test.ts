import { describe, expect, it } from "vitest";
import { normalizeSarahTaskProgressBroadcast } from "./sarahChatService";

describe("Sarah task progress Realtime payload", () => {
  const requestId = "71000000-0000-4000-8000-000000000001";

  it("accepts only the matching request and a newer version", () => {
    const message = { payload: {
      request_id: requestId,
      version: 4,
      status: "RUNNING",
      phase: "EXECUTING_TOOLS",
      current_capability: "lookup_customers",
      step_ledger: [{ capability: "lookup_customers", status: "succeeded" }],
      updated_at: "2026-12-01T17:00:00.000Z",
    } };
    expect(normalizeSarahTaskProgressBroadcast(message, requestId, 3)?.progress.steps).toEqual([
      { capability: "lookup_customers", status: "succeeded" },
    ]);
    expect(normalizeSarahTaskProgressBroadcast(message, requestId, 4)).toBeNull();
    expect(normalizeSarahTaskProgressBroadcast(message, "71000000-0000-4000-8000-000000000002")).toBeNull();
  });

  it("rejects malformed payloads and bounds the returned ledger", () => {
    expect(normalizeSarahTaskProgressBroadcast(null, requestId)).toBeNull();
    expect(normalizeSarahTaskProgressBroadcast({ payload: [] }, requestId)).toBeNull();
    const steps = Array.from({ length: 30 }, (_, index) => ({
      capability: `capability_${index}`,
      status: "succeeded",
    }));
    const normalized = normalizeSarahTaskProgressBroadcast({
      payload: { request_id: requestId, version: 1, step_ledger: steps, provider_retry_count: 999 },
    }, requestId);
    expect(normalized?.progress.steps).toHaveLength(24);
    expect(normalized?.progress.providerRetryCount).toBe(10);
  });
});
