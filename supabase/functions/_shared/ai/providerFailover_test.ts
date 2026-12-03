import {
  classifyProviderFailure,
  executeProviderChain,
  isProviderCircuitOpen,
  resetProviderHealthForTests,
} from "./providerFailover.ts";

Deno.test("provider failover moves immediately on quota and upstream errors", async () => {
  resetProviderHealthForTests();
  const visited: string[] = [];
  const result = await executeProviderChain(["primary", "backup"], async (providerId) => {
    visited.push(providerId);
    return providerId === "primary"
      ? { ok: false, status: 429, errorCode: "QUOTA" }
      : { ok: true, status: 200, value: "transcript" };
  });
  if (!result.ok || result.providerId !== "backup" || result.value !== "transcript") {
    throw new Error("Expected the backup provider to succeed.");
  }
  if (visited.join(",") !== "primary,backup") throw new Error("Failover must not add a delay or retry the exhausted provider.");
});

Deno.test("provider failover does not hide malformed requests behind another provider", async () => {
  resetProviderHealthForTests();
  const visited: string[] = [];
  const result = await executeProviderChain(["primary", "backup"], async (providerId) => {
    visited.push(providerId);
    return { ok: false, status: 400, errorCode: "INVALID_AUDIO" };
  });
  if (result.ok || visited.join(",") !== "primary") {
    throw new Error("A non-retryable request error must stop the provider chain.");
  }
});

Deno.test("quota exhaustion opens the circuit immediately for later requests", async () => {
  resetProviderHealthForTests();
  const now = 20_000;
  await executeProviderChain(["primary"], async () => ({
    ok: false,
    status: 429,
    retryAfterMs: 90_000,
  }), { now: () => now });
  if (!isProviderCircuitOpen("primary", now + 1)) {
    throw new Error("A known exhausted quota must be skipped immediately on the next request.");
  }
});

Deno.test("provider circuit breaker skips a repeatedly failing provider on the next request", async () => {
  resetProviderHealthForTests();
  let now = 10_000;
  for (let index = 0; index < 2; index += 1) {
    await executeProviderChain(["primary"], async () => ({ ok: false, status: 503 }), { now: () => now });
  }
  if (!isProviderCircuitOpen("primary", now)) throw new Error("Expected transient circuit to open after repeated failures.");
  const visited: string[] = [];
  const result = await executeProviderChain(["primary", "backup"], async (providerId) => {
    visited.push(providerId);
    return { ok: true, status: 200, value: "ok" };
  }, { now: () => now });
  if (!result.ok || visited.join(",") !== "backup") {
    throw new Error("An open circuit must be skipped to avoid wasting request latency.");
  }
});

Deno.test("provider failures are classified without exposing upstream bodies", () => {
  if (classifyProviderFailure(429) !== "RATE_LIMIT") throw new Error("429 must be a rate-limit failure.");
  if (classifyProviderFailure(503) !== "UPSTREAM_UNAVAILABLE") throw new Error("503 must be an upstream failure.");
  if (classifyProviderFailure(403) !== "CREDENTIAL_REJECTED") throw new Error("403 must be a credential failure.");
  if (classifyProviderFailure(400) !== "REQUEST_REJECTED") throw new Error("400 must be non-retryable.");
});

Deno.test("provider timeout is enforced even when an adapter ignores AbortSignal", async () => {
  resetProviderHealthForTests();
  const visited: string[] = [];
  const result = await executeProviderChain(
    ["hung-primary", "backup"],
    async (providerId) => {
      visited.push(providerId);
      if (providerId === "hung-primary") return await new Promise<never>(() => {});
      return { ok: true, status: 200, value: "backup-result" };
    },
    { timeoutMs: 1000 },
  );
  if (!result.ok || result.providerId !== "backup" || visited.join(",") !== "hung-primary,backup") {
    throw new Error("A hung provider must time out and fail over within the configured bound.");
  }
});

Deno.test("provider circuit health is isolated between LLM, STT, and TTS routes", async () => {
  resetProviderHealthForTests();
  const now = 30_000;
  await executeProviderChain(["shared-provider"], async () => ({
    ok: false,
    status: 429,
    retryAfterMs: 60_000,
  }), { now: () => now, healthScope: "tts" });
  if (!isProviderCircuitOpen("shared-provider", now + 1, "tts")) {
    throw new Error("The failing TTS route should open its own provider circuit.");
  }
  if (isProviderCircuitOpen("shared-provider", now + 1, "stt")
    || isProviderCircuitOpen("shared-provider", now + 1, "llm")) {
    throw new Error("TTS failure must not disable the same provider in STT or LLM.");
  }
});
