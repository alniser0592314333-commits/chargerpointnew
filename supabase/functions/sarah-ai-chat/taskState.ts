export type SarahStepStatus =
  | "succeeded"
  | "failed"
  | "not_executed"
  | "waiting_confirmation"
  | "pending"
  | "unknown";

export type SarahTaskOutcome =
  | "no_action_required"
  | "succeeded"
  | "partially_completed"
  | "failed"
  | "not_executed"
  | "waiting"
  | "in_progress"
  | "outcome_unknown";

export type SarahSuccessMode = "boolean_true" | "configured_true";

type ClassifyOptions = {
  readOnly: boolean;
  successMode?: SarahSuccessMode;
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

/**
 * A model response is never a success signal.
 * Read capabilities succeed only when a non-null database result was returned.
 * Mutations require an explicit positive result from their database/device contract.
 */
export function classifySarahStepResult(value: unknown, options: ClassifyOptions): SarahStepStatus {
  if (value === undefined || value === null) return "unknown";
  const result = asRecord(value);

  if (result) {
    if (result.executed === false || result.retry_after_prerequisites === true) return "not_executed";
    if (result.requires_bin === true) return "waiting_confirmation";
    if (result.ok === false || result.success === false || typeof result.error === "string") return "failed";
    if (result.ok === true || result.success === true) return "succeeded";
    if (options.successMode === "configured_true" && result.configured === true) return "succeeded";
    if (options.readOnly) return "succeeded";
    return "unknown";
  }

  if (Array.isArray(value)) return options.readOnly ? "succeeded" : "unknown";
  if (typeof value === "boolean") {
    if (options.successMode === "boolean_true" && value === true) return "succeeded";
    return value ? "succeeded" : "failed";
  }
  return "unknown";
}

export function deriveSarahTaskOutcome(statuses: readonly SarahStepStatus[]): SarahTaskOutcome {
  if (statuses.length === 0) return "no_action_required";
  if (statuses.includes("waiting_confirmation")) return "waiting";
  if (statuses.includes("pending")) return "in_progress";
  if (statuses.includes("unknown")) return "outcome_unknown";

  const succeeded = statuses.filter((status) => status === "succeeded").length;
  const failed = statuses.filter((status) => status === "failed").length;
  const notExecuted = statuses.filter((status) => status === "not_executed").length;

  if (succeeded === statuses.length) return "succeeded";
  if (succeeded > 0) return "partially_completed";
  if (failed > 0) return "failed";
  if (notExecuted > 0) return "not_executed";
  return "outcome_unknown";
}
