const FORBIDDEN_CHECKPOINT_KEYS = new Set([
  "bin",
  "pin",
  "password",
  "api_key",
  "apikey",
  "secret",
  "service_role_key",
  "supabase_service_role_key",
]);

export interface SanitizedSarahCheckpointState {
  state: Record<string, unknown>;
  removedSensitiveKeyCount: number;
}

/**
 * Remove sensitive values before persisting a durable task checkpoint.
 * PostgreSQL keeps its independent forbidden-key validator as a second guard.
 */
export const sanitizeSarahCheckpointState = (
  value: Record<string, unknown>,
): SanitizedSarahCheckpointState => {
  let removedSensitiveKeyCount = 0;

  const visit = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(visit);
    if (!input || typeof input !== "object") return input;

    const output: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(input as Record<string, unknown>)) {
      if (FORBIDDEN_CHECKPOINT_KEYS.has(key.toLowerCase())) {
        removedSensitiveKeyCount += 1;
        continue;
      }
      output[key] = visit(child);
    }
    return output;
  };

  return {
    state: visit(value) as Record<string, unknown>,
    removedSensitiveKeyCount,
  };
};
