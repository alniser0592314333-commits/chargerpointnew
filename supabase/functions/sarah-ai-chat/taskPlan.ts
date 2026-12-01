export type SarahPlanOperation = "read" | "mutation" | "external";
export type SarahPlanIntent = "general" | "read" | "mutation" | "compound";
export type SarahPlanRisk = "read" | "standard_write" | "secure_write" | "external_side_effect";

export type SarahPlanCall = {
  name: string;
  args: Record<string, unknown>;
  stepId: string;
};

export type SarahPlanStep = {
  index: number;
  stepId: string;
  capability: string;
  operation: SarahPlanOperation;
  risk: SarahPlanRisk;
  requiredCapabilities: string[];
  dependsOnStepIds: string[];
  missingPrerequisites: string[];
};

export type SarahExecutionPlan = {
  schemaVersion: 1;
  intent: SarahPlanIntent;
  steps: SarahPlanStep[];
  executionOrder: number[];
  deferredMutationIndices: number[];
  shouldDeferMutations: boolean;
};

export type SarahPlanBuildResult =
  | { ok: true; plan: SarahExecutionPlan }
  | { ok: false; reasonCode: string };

export type SarahPlanPolicy = {
  registeredCapabilityNames: ReadonlySet<string>;
  enabledCapabilityNames: ReadonlySet<string>;
  readOnlyCapabilityNames: ReadonlySet<string>;
  readPrerequisites: Readonly<Record<string, readonly string[]>>;
  mutationPrerequisites: Readonly<Record<string, readonly string[]>>;
  secureCapabilityNames: ReadonlySet<string>;
  readExecutionOrder: readonly string[];
  verifiedPrerequisiteNames: ReadonlySet<string>;
};

const asArgs = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

const requiredForMutation = (
  call: SarahPlanCall,
  policy: SarahPlanPolicy,
): string[] | null => {
  if (call.name === "repair_customer_payment_allocations") {
    return call.args.customer_code
      ? ["lookup_customers", "audit_customer_payment_allocations"]
      : ["audit_customer_payment_allocations"];
  }
  const required = policy.mutationPrerequisites[call.name];
  if (!required) return null;
  if (call.name === "adjust_customer_finances"
    && typeof call.args.action === "string"
    && call.args.action.trim().toUpperCase() === "REFUND") {
    return [...required, "get_customer_financial_history"];
  }
  return [...required];
};

const requiredForRead = (call: SarahPlanCall, policy: SarahPlanPolicy): string[] => {
  if (call.name === "audit_customer_payment_allocations" && call.args.customer_code) {
    return ["lookup_customers"];
  }
  return [...(policy.readPrerequisites[call.name] || [])];
};

/**
 * Select a bounded wave of reads that have no unresolved prerequisites.
 * Mutations are deliberately excluded and remain sequential in the orchestrator.
 */
export function selectIndependentReadBatch(
  executionOrder: readonly number[],
  steps: readonly SarahPlanStep[],
  readOnlyCapabilityNames: ReadonlySet<string>,
  maxBatchSize = 4,
): number[] {
  const limit = Number.isFinite(maxBatchSize) ? Math.max(1, Math.min(3, Math.trunc(maxBatchSize))) : 3;
  const selected: number[] = [];
  for (const index of executionOrder) {
    const step = steps[index];
    if (!step || !readOnlyCapabilityNames.has(step.capability)) break;
    // A blocked read must wait, but it must not prevent later independent
    // reads from joining this wave. The main executor still consumes results
    // in dependency order, so this only overlaps reads with no dependency edge.
    if (step.dependsOnStepIds.length > 0 || step.missingPrerequisites.length > 0) continue;
    selected.push(index);
    if (selected.length >= limit) break;
  }
  return selected.length > 1 ? selected : [];
}

export function buildSarahExecutionPlan(
  calls: readonly SarahPlanCall[],
  policy: SarahPlanPolicy,
): SarahPlanBuildResult {
  const seenStepIds = new Set<string>();
  for (const call of calls) {
    if (!policy.registeredCapabilityNames.has(call.name)) {
      return { ok: false, reasonCode: "AI_TOOL_UNKNOWN" };
    }
    if (!policy.enabledCapabilityNames.has(call.name)) {
      return { ok: false, reasonCode: "AI_CAPABILITY_PERMISSION_REQUIRED" };
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(call.stepId)) {
      return { ok: false, reasonCode: "AI_TASK_PLAN_STEP_ID_INVALID" };
    }
    if (seenStepIds.has(call.stepId)) {
      return { ok: false, reasonCode: "AI_TASK_PLAN_DUPLICATE_STEP" };
    }
    seenStepIds.add(call.stepId);
    if (!call.args || typeof call.args !== "object" || Array.isArray(call.args)) {
      return { ok: false, reasonCode: "AI_CAPABILITY_INPUT_INVALID" };
    }
  }

  const readCalls = calls.filter((call) => policy.readOnlyCapabilityNames.has(call.name));
  const mutationCalls = calls.filter((call) => !policy.readOnlyCapabilityNames.has(call.name));
  const callIndexByCapability = new Map<string, number[]>();
  calls.forEach((call, index) => {
    if (policy.readOnlyCapabilityNames.has(call.name)) {
      callIndexByCapability.set(call.name, [...(callIndexByCapability.get(call.name) || []), index]);
    }
  });

  const steps: SarahPlanStep[] = calls.map((call, index) => {
    const isRead = policy.readOnlyCapabilityNames.has(call.name);
    const operation: SarahPlanOperation = isRead
      ? "read"
      : call.name === "send_sms" || call.name === "request_manual_sync"
        ? "external"
        : "mutation";
    const risk: SarahPlanRisk = isRead
      ? "read"
      : operation === "external"
        ? "external_side_effect"
        : policy.secureCapabilityNames.has(call.name)
          ? "secure_write"
          : "standard_write";
    const required = isRead ? requiredForRead(call, policy) : requiredForMutation(call, policy) || [];
    const dependencies: string[] = [];
    const missing = required.filter((name) => {
      if (policy.verifiedPrerequisiteNames.has(name)) return false;
      const prerequisiteIndices = callIndexByCapability.get(name) || [];
      if (prerequisiteIndices.length > 0) {
        for (const prerequisiteIndex of prerequisiteIndices) {
          if (prerequisiteIndex !== index) dependencies.push(calls[prerequisiteIndex].stepId);
        }
        return false;
      }
      return true;
    });
    return {
      index,
      stepId: call.stepId,
      capability: call.name,
      operation,
      risk,
      requiredCapabilities: required,
      dependsOnStepIds: [...new Set(dependencies)],
      missingPrerequisites: missing,
    };
  });

  const missingRegistry = calls.some((call) =>
    !policy.readOnlyCapabilityNames.has(call.name) && !policy.mutationPrerequisites[call.name]
      && call.name !== "repair_customer_payment_allocations"
  );
  if (missingRegistry) return { ok: false, reasonCode: "CAPABILITY_PREREQUISITE_REGISTRY_MISSING" };

  for (const step of steps) {
    if (step.requiredCapabilities.some((name) => !policy.registeredCapabilityNames.has(name))) {
      return { ok: false, reasonCode: "CAPABILITY_PREREQUISITE_REGISTRY_INVALID" };
    }
  }

  const stepIndexById = new Map(steps.map((step) => [step.stepId, step.index]));
  for (const step of steps) {
    if (step.dependsOnStepIds.some((dependencyId) => !stepIndexById.has(dependencyId))) {
      return { ok: false, reasonCode: "CAPABILITY_PREREQUISITE_REGISTRY_INVALID" };
    }
  }
  const visiting = new Set<number>();
  const visited = new Set<number>();
  const hasCycle = (index: number): boolean => {
    if (visiting.has(index)) return true;
    if (visited.has(index)) return false;
    visiting.add(index);
    for (const dependencyId of steps[index].dependsOnStepIds) {
      const dependencyIndex = stepIndexById.get(dependencyId);
      if (dependencyIndex !== undefined && hasCycle(dependencyIndex)) return true;
    }
    visiting.delete(index);
    visited.add(index);
    return false;
  };
  if (steps.some((step) => hasCycle(step.index))) {
    return { ok: false, reasonCode: "CAPABILITY_PREREQUISITE_REGISTRY_INVALID" };
  }

  const effectiveMissing = (index: number, memo = new Map<number, string[]>()): string[] => {
    const cached = memo.get(index);
    if (cached) return cached;
    const missing = new Set(steps[index].missingPrerequisites);
    for (const dependencyId of steps[index].dependsOnStepIds) {
      const dependencyIndex = stepIndexById.get(dependencyId);
      if (dependencyIndex === undefined) continue;
      if (effectiveMissing(dependencyIndex, memo).length > 0) {
        missing.add(steps[dependencyIndex].capability);
      }
    }
    const result = [...missing];
    memo.set(index, result);
    return result;
  };
  for (const step of steps) {
    step.missingPrerequisites = effectiveMissing(step.index);
  }

  const missingPrerequisites = steps.map((step) => step.missingPrerequisites);
  const shouldDeferMutations = mutationCalls.length > 0
    && (readCalls.length > 0 || mutationCalls.some((call) => {
      const index = calls.indexOf(call);
      const required = requiredForMutation(call, policy);
      return !required || missingPrerequisites[index].length > 0;
    }));

  const priority = new Map(policy.readExecutionOrder.map((name, index) => [name, index]));
  const comparePriority = (a: number, b: number) => {
    const aPriority = priority.get(calls[a].name) ?? Number.MAX_SAFE_INTEGER;
    const bPriority = priority.get(calls[b].name) ?? Number.MAX_SAFE_INTEGER;
    return aPriority - bPriority || a - b;
  };
  const sortReads = (indices: number[]) => {
    const selected = new Set(indices);
    const indegree = new Map(indices.map((index) => [index, 0]));
    const dependents = new Map<number, number[]>();
    for (const index of indices) {
      for (const dependencyId of steps[index].dependsOnStepIds) {
        const dependencyIndex = stepIndexById.get(dependencyId);
        if (dependencyIndex === undefined || !selected.has(dependencyIndex)) continue;
        indegree.set(index, (indegree.get(index) || 0) + 1);
        dependents.set(dependencyIndex, [...(dependents.get(dependencyIndex) || []), index]);
      }
    }
    const ready = indices.filter((index) => indegree.get(index) === 0).sort(comparePriority);
    const ordered: number[] = [];
    while (ready.length > 0) {
      const nextIndex = ready.shift()!;
      ordered.push(nextIndex);
      for (const dependent of dependents.get(nextIndex) || []) {
        const remaining = (indegree.get(dependent) || 0) - 1;
        indegree.set(dependent, remaining);
        if (remaining === 0) {
          ready.push(dependent);
          ready.sort(comparePriority);
        }
      }
    }
    return ordered;
  };

  let executionOrder: number[];
  if (mutationCalls.length > 0 && !shouldDeferMutations) {
    executionOrder = calls.map((call, index) => ({ call, index }))
      .filter(({ call }) => !policy.readOnlyCapabilityNames.has(call.name))
      .map(({ index }) => index);
  } else if (mutationCalls.length === 0) {
    executionOrder = sortReads(calls.map((call, index) => index)
      .filter((index) => policy.readOnlyCapabilityNames.has(calls[index].name)
        && missingPrerequisites[index].length === 0));
  } else {
    executionOrder = sortReads(calls.map((call, index) => index)
      .filter((index) => policy.readOnlyCapabilityNames.has(calls[index].name)
        && missingPrerequisites[index].length === 0));
  }

  const intent: SarahPlanIntent = readCalls.length > 0 && mutationCalls.length > 0
    ? "compound"
    : mutationCalls.length > 0
      ? "mutation"
      : readCalls.length > 0
        ? "read"
        : "general";

  return {
    ok: true,
    plan: {
      schemaVersion: 1,
      intent,
      steps,
      executionOrder,
      deferredMutationIndices: shouldDeferMutations
        ? calls.map((call, index) => ({ call, index }))
          .filter(({ call }) => !policy.readOnlyCapabilityNames.has(call.name))
          .map(({ index }) => index)
        : [],
      shouldDeferMutations,
    },
  };
}


/**
 * Select a bounded wave of independent order creations.
 *
 * Order creation is safe to overlap only when every mutation in this execution
 * wave is an order creation for a different, already-resolved customer.
 * Each call receives a deterministic request ID in the orchestrator and the
 * database RPC enforces idempotency. Same-customer writes and mixed mutation
 * types remain sequential to preserve business ordering.
 */
export function selectIndependentOrderCreationBatch(
  executionOrder: readonly number[],
  steps: readonly SarahPlanStep[],
  calls: readonly SarahPlanCall[],
  maxBatchSize = 3,
): number[] {
  if (executionOrder.length < 2) return [];
  const limit = Number.isFinite(maxBatchSize)
    ? Math.max(1, Math.min(3, Math.trunc(maxBatchSize)))
    : 3;
  if (executionOrder.some((index) => {
    const step = steps[index];
    return !step
      || step.capability !== "create_order_with_items"
      || step.dependsOnStepIds.length > 0
      || step.missingPrerequisites.length > 0;
  })) return [];

  const selected: number[] = [];
  const customerCodes = new Set<string>();
  for (const index of executionOrder) {
    const call = calls[index];
    const code = typeof call?.args?.customer_code === "string"
      ? call.args.customer_code.trim().toUpperCase()
      : "";
    if (!/^[A-F0-9]{4}$/.test(code) || customerCodes.has(code)) return [];
    customerCodes.add(code);
    selected.push(index);
    if (selected.length >= limit) break;
  }
  return selected.length > 1 ? selected : [];
}
