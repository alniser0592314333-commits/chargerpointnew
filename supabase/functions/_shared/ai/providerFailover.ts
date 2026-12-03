export type ProviderFailureClass =
  | "RATE_LIMIT"
  | "UPSTREAM_UNAVAILABLE"
  | "TIMEOUT"
  | "TRANSPORT"
  | "CREDENTIAL_REJECTED"
  | "REQUEST_REJECTED";

export type ProviderHttpResult<T> = {
  ok: boolean;
  status: number;
  value?: T;
  errorCode?: string;
  retryAfterMs?: number;
};

export type ProviderAttempt<T> = {
  providerId: string;
  result: ProviderHttpResult<T>;
};

export type ProviderAttemptSummary = {
  providerId: string;
  status: number | null;
  failureClass: ProviderFailureClass | null;
  durationMs: number;
};

type ProviderHealth = {
  consecutiveFailures: number;
  openUntil: number;
  lastFailureClass: ProviderFailureClass | null;
};

const health = new Map<string, ProviderHealth>();
const TRANSIENT_FAILURE_THRESHOLD = 2;
const TRANSIENT_COOLDOWN_MS = 20_000;
const CREDENTIAL_COOLDOWN_MS = 5 * 60_000;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const MAX_TRACKED_PROVIDERS = 32;

export const classifyProviderFailure = (
  status: number | null,
  error?: unknown,
): ProviderFailureClass => {
  if (error instanceof DOMException && error.name === "AbortError") return "TIMEOUT";
  if (status === 401 || status === 403) return "CREDENTIAL_REJECTED";
  if (status === 429) return "RATE_LIMIT";
  if (status === 408 || status === 425 || status === 500 || status === 502 || status === 503 || status === 504) {
    return "UPSTREAM_UNAVAILABLE";
  }
  if (status === null) return "TRANSPORT";
  return "REQUEST_REJECTED";
};

export const isProviderFailureRetryable = (failureClass: ProviderFailureClass): boolean =>
  failureClass !== "REQUEST_REJECTED";

const stateFor = (providerId: string): ProviderHealth => {
  const current = health.get(providerId);
  if (current) return current;
  const next = { consecutiveFailures: 0, openUntil: 0, lastFailureClass: null };
  if (health.size >= MAX_TRACKED_PROVIDERS) {
    const oldest = health.keys().next().value;
    if (typeof oldest === "string") health.delete(oldest);
  }
  health.set(providerId, next);
  return next;
};

const recordSuccess = (providerId: string) => {
  health.set(providerId, { consecutiveFailures: 0, openUntil: 0, lastFailureClass: null });
};

const recordFailure = (providerId: string, failureClass: ProviderFailureClass, now: number, retryAfterMs?: number) => {
  const current = stateFor(providerId);
  const failures = current.consecutiveFailures + 1;
  const shouldOpen = failureClass === "CREDENTIAL_REJECTED" || failureClass === "RATE_LIMIT" || failures >= TRANSIENT_FAILURE_THRESHOLD;
  const cooldown = failureClass === "CREDENTIAL_REJECTED" ? CREDENTIAL_COOLDOWN_MS
    : failureClass === "RATE_LIMIT" ? Math.min(Math.max(retryAfterMs ?? RATE_LIMIT_COOLDOWN_MS, 15_000), 15 * 60_000)
    : TRANSIENT_COOLDOWN_MS;
  health.set(providerId, {
    consecutiveFailures: failures,
    openUntil: shouldOpen ? now + cooldown : 0,
    lastFailureClass: failureClass,
  });
};

const healthKey = (providerId: string, scope?: string) => scope ? `${scope}:${providerId}` : providerId;

export const isProviderCircuitOpen = (providerId: string, now = Date.now(), scope?: string): boolean =>
  stateFor(healthKey(providerId, scope)).openUntil > now;

export const resetProviderHealthForTests = () => health.clear();

export async function executeProviderChain<T>(
  providers: readonly string[],
  invoke: (providerId: string, signal: AbortSignal) => Promise<ProviderHttpResult<T>>,
  options: {
    timeoutMs?: number;
    now?: () => number;
    healthScope?: string;
    onAttempt?: (summary: ProviderAttemptSummary) => void;
  } = {},
): Promise<{ ok: true; providerId: string; value: T; attempts: ProviderAttemptSummary[] } | {
  ok: false; providerId: string | null; status: number | null; errorCode: string; attempts: ProviderAttemptSummary[];
}> {
  const attempts: ProviderAttemptSummary[] = [];
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 20_000, 1_000), 60_000);
  const now = options.now ?? Date.now;
  let lastProviderId: string | null = null;
  let lastStatus: number | null = null;
  let lastErrorCode = "PROVIDERS_UNAVAILABLE";

  for (const providerId of providers) {
    if (!providerId || isProviderCircuitOpen(providerId, now(), options.healthScope)) continue;
    const providerHealthKey = healthKey(providerId, options.healthScope);
    lastProviderId = providerId;
    const startedAt = now();
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let result: ProviderHttpResult<T> | null = null;
    let thrown: unknown = null;
    try {
      // Enforce the deadline even if an adapter accidentally ignores AbortSignal.
      // Aborting alone is advisory; Promise.race makes the caller's latency bound real.
      const deadline = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(new DOMException("Provider request timed out", "AbortError"));
        }, timeoutMs);
      });
      result = await Promise.race([
        invoke(providerId, controller.signal),
        deadline,
      ]);
    } catch (error) {
      thrown = error;
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }

    const durationMs = Math.max(0, now() - startedAt);
    const failureClass = result?.ok === true ? null : classifyProviderFailure(result?.status ?? null, thrown);
    const summary: ProviderAttemptSummary = {
      providerId,
      status: result?.status ?? null,
      failureClass,
      durationMs,
    };
    attempts.push(summary);
    options.onAttempt?.(summary);

    if (result?.ok === true && result.value !== undefined) {
      recordSuccess(providerHealthKey);
      return { ok: true, providerId, value: result.value, attempts };
    }

    lastStatus = result?.status ?? null;
    lastErrorCode = result?.errorCode || (failureClass === "CREDENTIAL_REJECTED"
      ? "PROVIDER_CREDENTIAL_REJECTED"
      : failureClass === "RATE_LIMIT"
      ? "PROVIDER_RATE_LIMITED"
      : failureClass === "TIMEOUT"
      ? "PROVIDER_TIMEOUT"
      : failureClass === "TRANSPORT"
      ? "PROVIDER_TRANSPORT_FAILED"
      : failureClass === "REQUEST_REJECTED"
      ? "PROVIDER_REQUEST_REJECTED"
      : "PROVIDER_UNAVAILABLE");

    if (failureClass) recordFailure(providerHealthKey, failureClass, now(), result?.retryAfterMs);
    if (!failureClass || !isProviderFailureRetryable(failureClass)) break;
  }

  return { ok: false, providerId: lastProviderId, status: lastStatus, errorCode: lastErrorCode, attempts };
}
