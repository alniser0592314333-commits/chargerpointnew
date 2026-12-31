/**
 * Dependency-Aware Outbox Scheduler (Phase B.3)
 * Enforces topological dependency ordering, priority tie-breaking,
 * cycle detection, and BLOCKED -> READY state transitions.
 *
 * Core rule:
 * DEPENDENCY ORDER OVERRIDES PRIORITY.
 * Priority may only be used among commands that are already dependency-ready.
 */

import { ID } from '../../types/common';
import { localDb, OutboxRecord, SyncHistoryRecord } from '../localDb/localDb';

export interface SchedulerDiagnosticEvent {
  stage: string;
  commandId?: ID;
  dependencyId?: ID;
  candidateIndex?: number;
  candidateCount?: number;
  dependencyIndex?: number;
  dependencyCount?: number;
}

export interface SchedulerResult {
  ready: OutboxRecord[];
  blocked: Map<ID, { record: OutboxRecord; unsatisfiedDependencies: ID[]; reason?: string }>;
  cyclic: Set<ID>;
}


export interface OutboxDependencyIndex {
  byReferenceId: Map<ID, OutboxRecord[]>;
  byPayloadOrderId: Map<ID, OutboxRecord[]>;
  byAggregateId: Map<ID, OutboxRecord[]>;
  orderMutationsByOrderId: Map<ID, Array<{ record: OutboxRecord; createdAtMs: number }>>;
  customerMutationsByCustomerId: Map<ID, Array<{ record: OutboxRecord; createdAtMs: number }>>;
  positionByCommandId: Map<ID, number>;
}

const ORDER_MUTATION_TYPES = new Set([
  'ADD_ORDER_ITEM', 'DELIVER_ORDER_ITEM', 'CANCEL_ORDER_ITEM', 'CANCEL_ORDER', 'UPDATE_ORDER',
]);
const CUSTOMER_MUTATION_TYPES = new Set([
  'CREATE_CUSTOMER', 'UPDATE_CUSTOMER', 'EDIT_CUSTOMER', 'SOFT_DELETE_CUSTOMER',
]);

function appendIndexedRecord(map: Map<ID, OutboxRecord[]>, key: unknown, record: OutboxRecord): void {
  if (typeof key !== 'string' || !key) return;
  const records = map.get(key);
  if (records) records.push(record);
  else map.set(key, [record]);
}

function appendMutation(
  map: Map<ID, Array<{ record: OutboxRecord; createdAtMs: number }>>,
  key: unknown,
  record: OutboxRecord,
  createdAtMs: number
): void {
  if (typeof key !== 'string' || !key || !Number.isFinite(createdAtMs)) return;
  const records = map.get(key);
  const entry = { record, createdAtMs };
  if (records) records.push(entry);
  else map.set(key, [entry]);
}

/** Build immutable per-scheduler-pass indexes; no persisted state is changed. */
export function buildOutboxDependencyIndex(allOutbox: OutboxRecord[]): OutboxDependencyIndex {
  const index: OutboxDependencyIndex = {
    byReferenceId: new Map(),
    byPayloadOrderId: new Map(),
    byAggregateId: new Map(),
    orderMutationsByOrderId: new Map(),
    customerMutationsByCustomerId: new Map(),
    positionByCommandId: new Map(),
  };

  allOutbox.forEach((record, position) => {
    index.positionByCommandId.set(record.commandId, position);
    const payload = record.payload && typeof record.payload === 'object' ? record.payload as any : {};
    const references = new Set<unknown>([record.commandId, record.aggregateId, payload.id]);
    for (const reference of references) appendIndexedRecord(index.byReferenceId, reference, record);

    appendIndexedRecord(index.byPayloadOrderId, payload.orderId, record);
    appendIndexedRecord(index.byAggregateId, record.aggregateId, record);

    const createdAtMs = new Date(record.createdAt || 0).getTime();
    const orderId = typeof payload.orderId === 'string'
      ? payload.orderId
      : record.aggregateType === 'orders' && typeof record.aggregateId === 'string'
        ? record.aggregateId
        : undefined;
    if (ORDER_MUTATION_TYPES.has(record.commandType) && orderId) {
      appendMutation(index.orderMutationsByOrderId, orderId, record, createdAtMs);
    }

    const customerId = record.aggregateType === 'customers' && typeof record.aggregateId === 'string'
      ? record.aggregateId
      : typeof payload.id === 'string'
        ? payload.id
        : undefined;
    if (CUSTOMER_MUTATION_TYPES.has(record.commandType) && customerId) {
      appendMutation(index.customerMutationsByCustomerId, customerId, record, createdAtMs);
    }
  });

  for (const mutations of index.orderMutationsByOrderId.values()) {
    mutations.sort((a, b) => a.createdAtMs - b.createdAtMs);
  }
  for (const mutations of index.customerMutationsByCustomerId.values()) {
    mutations.sort((a, b) => a.createdAtMs - b.createdAtMs);
  }
  return index;
}

function findPreviousMutation(
  mutations: Array<{ record: OutboxRecord; createdAtMs: number }> | undefined,
  currentCommandId: ID,
  currentCreatedAtMs: number
): OutboxRecord | undefined {
  if (!mutations || !Number.isFinite(currentCreatedAtMs)) return undefined;
  // Upper-bound search for the latest mutation strictly older than this command.
  let low = 0;
  let high = mutations.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (mutations[middle].createdAtMs < currentCreatedAtMs) low = middle + 1;
    else high = middle;
  }
  const latestTimestamp = mutations[low - 1]?.createdAtMs;
  if (latestTimestamp === undefined) return undefined;
  // Preserve the original stable-sort tie behavior: among equally recent
  // predecessors, the first record in Outbox order wins.
  let firstAtLatestTimestamp = low - 1;
  while (
    firstAtLatestTimestamp > 0 &&
    mutations[firstAtLatestTimestamp - 1].createdAtMs === latestTimestamp
  ) {
    firstAtLatestTimestamp--;
  }
  for (let index = firstAtLatestTimestamp; index < low; index++) {
    if (mutations[index].record.commandId !== currentCommandId) return mutations[index].record;
  }
  return undefined;
}

/**
 * Extracts all dependencies for a command from explicit declarations
 * and implicit domain entity relationships.
 */
export function extractCommandDependencies(
  item: OutboxRecord,
  allOutbox: OutboxRecord[],
  dependencyIndex: OutboxDependencyIndex = buildOutboxDependencyIndex(allOutbox)
): ID[] {
  const deps = new Set<ID>();

  // 1. Explicit single dependency ID on record
  if (item.dependencyCommandId) {
    deps.add(item.dependencyCommandId);
  }

  // 2. Explicit dependency arrays on record
  if (Array.isArray(item.dependencyCommandIds)) {
    for (const id of item.dependencyCommandIds) {
      if (id) deps.add(id);
    }
  }
  if (Array.isArray(item.dependencies)) {
    for (const id of item.dependencies) {
      if (id) deps.add(id);
    }
  }

  // 3. Payload explicit dependencies
  // Outbox payloads are untrusted persisted data and may be null/undefined in legacy rows.
  // Normalize non-object payloads before domain dependency checks below.
  const payload = item.payload && typeof item.payload === 'object' ? item.payload as any : {};
  if (payload && typeof payload === 'object') {
    if (payload.dependencyCommandId && typeof payload.dependencyCommandId === 'string') {
      deps.add(payload.dependencyCommandId);
    }
    if (Array.isArray(payload.dependencyCommandIds)) {
      for (const id of payload.dependencyCommandIds) {
        if (id && typeof id === 'string') deps.add(id);
      }
    }
    if (Array.isArray(payload.dependencies)) {
      for (const id of payload.dependencies) {
        if (id && typeof id === 'string') deps.add(id);
      }
    }
    if (payload.dependsOn) {
      if (Array.isArray(payload.dependsOn)) {
        for (const id of payload.dependsOn) {
          if (id && typeof id === 'string') deps.add(id);
        }
      } else if (typeof payload.dependsOn === 'string') {
        deps.add(payload.dependsOn);
      }
    }

    // 4. Domain entity relationships:
    // Helper to find matching outbox commands by aggregateId, commandId, or payload id
    const checkCandidate = (candidateId: unknown, validTypes?: string[], isStructural: boolean = false) => {
      if (!candidateId || typeof candidateId !== 'string') return;
      let matchedInActiveOutbox = false;
      const matchingRecords = dependencyIndex.byReferenceId.get(candidateId) || [];
      for (const other of matchingRecords) {
        if (other.commandId === item.commandId) continue;
        if (
          !validTypes ||
          // Dependency types describe prerequisite commands, not every command
          // that happens to mutate the same aggregate. Matching aggregateType here
          // incorrectly makes unrelated updates/closures block structural operations.
          validTypes.includes(other.commandType)
        ) {
          deps.add(other.commandId);
          matchedInActiveOutbox = true;
        }
      }
      if (!matchedInActiveOutbox) {
        if (
          item.dependencyCommandId === candidateId ||
          item.dependencyCommandIds?.includes(candidateId as string) ||
          item.dependencies?.includes(candidateId as string) ||
          (item.payload && (item.payload as any).dependencyCommandId === candidateId)
        ) {
          deps.add(candidateId as string);
        } else if (isStructural) {
          // Keep structural entity references in the dependency graph even when
          // no CREATE/OPEN command is currently in the Outbox. The scheduler
          // must verify that the referenced entity already exists locally;
          // otherwise a CREATE_ORDER could be pushed without its day/customer.
          deps.add(candidateId as string);
        }
      }
    };

    // CREATE_ORDER depends on CREATE_DAY / OPEN_DAY (dayId) and CREATE_CUSTOMER (customerId)
    if (item.commandType === 'CREATE_ORDER') {
      const businessDayId = payload.dayId || payload.day_id || payload.businessDayId || payload.business_day_id;
      if (businessDayId) checkCandidate(businessDayId, ['CREATE_DAY', 'OPEN_DAY', 'CREATE_BUSINESS_DAY', 'business_days'], true);
      if (payload.customerId) checkCandidate(payload.customerId, ['CREATE_CUSTOMER', 'customers'], false);

    }
    // A CANCEL_ORDER mutation must wait for all local commands that still
    // reference the same order, otherwise a late ADD_ORDER_ITEM could arrive
    // after the server has already cancelled the order.
    if (item.commandType === 'CANCEL_ORDER') {
      const related = new Map<ID, OutboxRecord>();
      for (const other of dependencyIndex.byPayloadOrderId.get(payload.id) || []) related.set(other.commandId, other);
      for (const other of dependencyIndex.byPayloadOrderId.get(payload.orderId) || []) related.set(other.commandId, other);
      for (const other of dependencyIndex.byAggregateId.get(payload.id) || []) related.set(other.commandId, other);
      const relatedInOutboxOrder = Array.from(related.values()).sort(
        (a, b) => (dependencyIndex.positionByCommandId.get(a.commandId) ?? 0) -
          (dependencyIndex.positionByCommandId.get(b.commandId) ?? 0)
      );
      for (const other of relatedInOutboxOrder) {
        if (other.commandId === item.commandId) continue;
        const op = other.payload as any;
        if (op?.orderId === payload.id || op?.orderId === payload.orderId || other.aggregateId === payload.id) {
          deps.add(other.commandId);
        }
      }
    }
    // Day renumbering may depend on a real pending day-creation command,
    // but it must not inherit generic CREATE_ORDER structural-history dependencies.
    // If no CREATE_DAY/OPEN_DAY command is pending, the day is assumed to already
    // exist remotely; a historical failed renumber must not block a newer attempt.
    else if (item.commandType === 'RENUMBER_DAY_ORDERS') {
      if (payload.dayId) checkCandidate(payload.dayId, ['CREATE_DAY', 'OPEN_DAY', 'CREATE_BUSINESS_DAY'], false);
    }
    // Item commands (DELIVER_ORDER_ITEM, CANCEL_ORDER_ITEM, etc.) depend on ADD_ORDER_ITEM (itemId / orderItemId)
    else if (item.commandType === 'DELIVER_ORDER_ITEM' || item.commandType === 'CANCEL_ORDER_ITEM' || payload.itemId || payload.orderItemId) {
      const targetItemId = payload.itemId || payload.orderItemId;
      if (targetItemId) {
        checkCandidate(targetItemId, ['ADD_ORDER_ITEM'], true);
      }
      if (payload.orderId) {
        checkCandidate(payload.orderId, ['CREATE_ORDER', 'orders'], true);
      }
    }
    // ADD_ORDER_ITEM depends on CREATE_ORDER (orderId) and CREATE_DEVICE_TYPE (deviceTypeId)
    else if (item.commandType === 'ADD_ORDER_ITEM' || item.aggregateType === 'order_items') {
      if (payload.orderId) checkCandidate(payload.orderId, ['CREATE_ORDER', 'orders'], true);
      if (payload.deviceTypeId) checkCandidate(payload.deviceTypeId, ['CREATE_DEVICE_TYPE', 'device_types'], false);
    }
    // Delivery/cancellation of an item can be queued while offline immediately
    // after the item is created. It must never reach the server before the
    // corresponding ADD_ORDER_ITEM command has been accepted.
    else if (item.commandType === 'CREATE_GOAL' || item.commandType === 'UPDATE_GOAL_CONFIG' || item.commandType === 'UPDATE_GOAL_PROGRESS') {
      if (payload.customerId) checkCandidate(payload.customerId, ['CREATE_CUSTOMER', 'customers'], false);
      if (payload.goalId && item.commandType !== 'CREATE_GOAL') checkCandidate(payload.goalId, ['CREATE_GOAL', 'goals'], true);
    }
    else if (item.commandType === 'RECORD_GOAL_REQUEST' || item.commandType === 'APPROVE_GOAL_REQUEST' || item.commandType === 'REJECT_GOAL_REQUEST') {
      if (payload.customerId) checkCandidate(payload.customerId, ['CREATE_CUSTOMER', 'customers'], false);
      if (payload.requestId) checkCandidate(payload.requestId, ['RECORD_GOAL_REQUEST', 'goal_requests'], true);
    }
    else if (item.commandType === 'DELIVER_ORDER_ITEM' || item.commandType === 'CANCEL_ORDER_ITEM') {
      const itemId = payload.itemId || payload.orderItemId || payload.id;
      if (itemId) checkCandidate(itemId, ['ADD_ORDER_ITEM', 'order_items'], true);
    } else {
      // Only entity-creation commands are prerequisites for structural references.
      // Matching any command by aggregateId makes two payments on the same customer
      // depend on each other and creates a permanent cycle.
      if (payload.orderId) checkCandidate(payload.orderId, ['CREATE_ORDER', 'orders'], true);
      if (payload.customerId) checkCandidate(payload.customerId, ['CREATE_CUSTOMER', 'customers'], false);
      const businessDayId = payload.dayId || payload.day_id || payload.businessDayId || payload.business_day_id;
      if (businessDayId) checkCandidate(businessDayId, ['CREATE_DAY', 'OPEN_DAY', 'CREATE_BUSINESS_DAY', 'business_days'], true);
      if (payload.deviceTypeId) checkCandidate(payload.deviceTypeId, ['CREATE_DEVICE_TYPE', 'device_types'], false);
    }
  }

  // 5. Serialize mutations within the same order.
  // An order is a causal stream: a later item mutation must not jump over
  // an earlier delivery/cancellation that is still waiting for authorization.
  // This is deliberately limited to order mutations; customer payments,
  // credits, goals, and unrelated entities remain independently schedulable.
  const currentOrderId =
    typeof payload.orderId === 'string'
      ? payload.orderId
      : item.aggregateType === 'orders' && typeof item.aggregateId === 'string'
        ? item.aggregateId
        : undefined;

  if (currentOrderId && ORDER_MUTATION_TYPES.has(item.commandType)) {
    const currentCreatedAt = new Date(item.createdAt || 0).getTime();
    const previousOrderMutation = findPreviousMutation(
      dependencyIndex.orderMutationsByOrderId.get(currentOrderId),
      item.commandId,
      currentCreatedAt
    );

    // Depend only on the immediately preceding order mutation. If it is
    // accepted the dependency is satisfied; if it is blocked/failed, this
    // command remains blocked behind it instead of overtaking it.
    if (previousOrderMutation) deps.add(previousOrderMutation.commandId);
  }

  // 6. Serialize mutations within the same customer aggregate.
  // Customer updates use an optimistic server version. If an earlier local
  // update is rejected (for example, because its protected BIN was missing),
  // a later update must not overtake it with a version that assumes the earlier
  // command committed. Keep the chain scoped to customer mutations only.
  const currentCustomerId =
    item.aggregateType === 'customers' && typeof item.aggregateId === 'string'
      ? item.aggregateId
      : typeof payload.id === 'string'
        ? payload.id
        : undefined;

  if (currentCustomerId && CUSTOMER_MUTATION_TYPES.has(item.commandType)) {
    const currentCreatedAt = new Date(item.createdAt || 0).getTime();
    const previousCustomerMutation = findPreviousMutation(
      dependencyIndex.customerMutationsByCustomerId.get(currentCustomerId),
      item.commandId,
      currentCreatedAt
    );

    // Only the immediately preceding customer mutation is a dependency.
    // Accepted predecessors release the next command; failed/conflicted ones
    // keep later versions blocked until the earlier edit is repaired.
    if (previousCustomerMutation) deps.add(previousCustomerMutation.commandId);
  }

  // Remove self-references
  deps.delete(item.commandId);
  return Array.from(deps);
}

/**
 * Non-recursive, iterative cycle detection on a directed dependency graph.
 * Avoids uncontrolled recursion and prevents infinite loops.
 */
export function detectCycles(
  commandIds: ID[],
  getDependencies: (id: ID) => ID[]
): Set<ID> {
  const cyclic = new Set<ID>();
  const candidateIdSet = new Set(commandIds);
  const state = new Map<ID, 'visiting' | 'visited'>();

  for (const startId of commandIds) {
    if (state.get(startId) === 'visited') continue;

    const path: ID[] = [];
    const stack: { id: ID; depIndex: number }[] = [{ id: startId, depIndex: 0 }];
    state.set(startId, 'visiting');
    path.push(startId);

    while (stack.length > 0) {
      const current = stack[stack.length - 1];
      const deps = getDependencies(current.id);

      if (current.depIndex < deps.length) {
        const nextId = deps[current.depIndex];
        current.depIndex++;

        // Only traverse nodes that are part of the target candidate set
        if (!candidateIdSet.has(nextId)) continue;

        const nextState = state.get(nextId);
        if (nextState === 'visiting') {
          // Detected cycle! Mark all nodes along the cycle path
          const cycleStart = path.indexOf(nextId);
          if (cycleStart !== -1) {
            for (let i = cycleStart; i < path.length; i++) {
              cyclic.add(path[i]);
            }
          }
          cyclic.add(nextId);
        } else if (!nextState) {
          state.set(nextId, 'visiting');
          path.push(nextId);
          stack.push({ id: nextId, depIndex: 0 });
        }
      } else {
        state.set(current.id, 'visited');
        path.pop();
        stack.pop();
      }
    }
  }

  return cyclic;
}

/**
 * Sorts dependency-ready commands.
 * Rule: Priority descending (higher number first).
 * Tie-breaker: createdAt ascending (FIFO).
 */
export function sortReadyCommands(ready: OutboxRecord[]): OutboxRecord[] {
  return [...ready].sort((a, b) => {
    const priorityA = a.priority ?? 0;
    const priorityB = b.priority ?? 0;
    if (priorityB !== priorityA) {
      return priorityB - priorityA;
    }
    const timeA = new Date(a.createdAt || 0).getTime();
    const timeB = new Date(b.createdAt || 0).getTime();
    return timeA - timeB;
  });
}

export class OutboxScheduler {
  /**
   * Evaluates candidates against the outbox and history state to determine:
   * - Ready commands (dependencies satisfied, sorted by priority then FIFO)
   * - Blocked commands (waiting on unsatisfied dependencies)
   * - Cyclic commands (involved in a circular dependency)
   */
  async schedule(
    candidates: OutboxRecord[],
    allOutbox: OutboxRecord[],
    historyLookup?: (id: ID) => Promise<SyncHistoryRecord | null>,
    onDiagnostic?: (event: SchedulerDiagnosticEvent) => void
  ): Promise<SchedulerResult> {
    const candidateIds = candidates.map(c => c.commandId);
    const allOutboxMap = new Map<ID, OutboxRecord>(allOutbox.map(o => [o.commandId, o]));
    const dependencyIndex = buildOutboxDependencyIndex(allOutbox);

    // 1. Build dependency map for each candidate using one shared index.
    const depMap = new Map<ID, ID[]>();
    for (const candidate of candidates) {
      const deps = extractCommandDependencies(candidate, allOutbox, dependencyIndex);
      depMap.set(candidate.commandId, deps);
    }

    // 2. Detect cycles among candidate commands
    const cyclic = detectCycles(candidateIds, (id) => depMap.get(id) || []);

    const ready: OutboxRecord[] = [];
    const blocked = new Map<ID, { record: OutboxRecord; unsatisfiedDependencies: ID[]; reason?: string }>();

    // Cache history lookups within this schedule pass
    const historyCache = new Map<ID, SyncHistoryRecord | null>();
    const entityExistenceCache = new Map<ID, boolean>();
    const getHistory = async (id: ID): Promise<SyncHistoryRecord | null> => {
      if (historyCache.has(id)) return historyCache.get(id)!;
      if (!historyLookup) return null;
      const h = await historyLookup(id);
      historyCache.set(id, h);
      return h;
    };

    // 3. Evaluate each candidate
    for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
      const candidate = candidates[candidateIndex];
      const id = candidate.commandId;
      onDiagnostic?.({ stage: 'candidate.start', commandId: id, candidateIndex: candidateIndex + 1, candidateCount: candidates.length });

      if (cyclic.has(id)) {
        blocked.set(id, {
          record: candidate,
          unsatisfiedDependencies: depMap.get(id) || [],
          reason: 'Circular dependency detected',
        });
        continue;
      }

      const deps = depMap.get(id) || [];
      const unsatisfied: ID[] = [];

      for (let dependencyIndex = 0; dependencyIndex < deps.length; dependencyIndex++) {
        const depId = deps[dependencyIndex];
        onDiagnostic?.({ stage: 'dependency.start', commandId: id, dependencyId: depId, candidateIndex: candidateIndex + 1, candidateCount: candidates.length, dependencyIndex: dependencyIndex + 1, dependencyCount: deps.length });
        // extractCommandDependencies converts valid creator dependencies to command IDs.
        // Remaining IDs may be structural entity references (e.g. an existing order item),
        // so resolving those by aggregateId would incorrectly make two concurrent mutations
        // of the same entity depend on each other and form a deadlock cycle.
        const outboxDep = allOutboxMap.get(depId);

        if (outboxDep) {
          // In outbox: satisfied ONLY if accepted
          if (outboxDep.status !== 'accepted') {
            unsatisfied.push(outboxDep.commandId || depId);
          }
        } else {
          // 2. Check local history (by commandId or entityId/aggregateId)
          onDiagnostic?.({ stage: 'dependency.history_lookup.start', commandId: id, dependencyId: depId, candidateIndex: candidateIndex + 1, candidateCount: candidates.length, dependencyIndex: dependencyIndex + 1, dependencyCount: deps.length });
          const historyDep = await getHistory(depId);
          onDiagnostic?.({ stage: 'dependency.history_lookup.complete', commandId: id, dependencyId: depId, candidateIndex: candidateIndex + 1, candidateCount: candidates.length, dependencyIndex: dependencyIndex + 1, dependencyCount: deps.length });
          const isOwnCommandHistory = Boolean(
            historyDep &&
            (historyDep.commandId === candidate.commandId || historyDep.historyId === candidate.commandId)
          );
          if (historyDep && !isOwnCommandHistory) {
            if (historyDep.state === 'SUCCESS' || historyDep.state === 'SUCCEEDED') {
              // Satisfied by a previous command on this entity.
            } else {
              // A prior prerequisite failed, is blocked, or has not completed.
              unsatisfied.push(historyDep.commandId || depId);
            }
          } else {
            // No prior prerequisite history exists. Ignore this candidate's own
            // history row and check whether the referenced entity is already local.
            // Check if the entity already exists locally in DB (e.g. existing order, day, customer, device, item)
            let entityExistsLocally = entityExistenceCache.get(depId);
            if (entityExistsLocally === undefined) {
              onDiagnostic?.({ stage: 'dependency.local_entity_lookup.start', commandId: id, dependencyId: depId, candidateIndex: candidateIndex + 1, candidateCount: candidates.length, dependencyIndex: dependencyIndex + 1, dependencyCount: deps.length });
              const [
                existsInDays,
                existsInOrders,
                existsInCustomers,
                existsInDevices,
                existsInItems,
                existsInGoals,
                existsInGoalRequests,
              ] = await Promise.all([
                localDb.get('businessDays', depId).catch(() => null),
                localDb.get('orders', depId).catch(() => null),
                localDb.get('customers', depId).catch(() => null),
                localDb.get('deviceTypes', depId).catch(() => null),
                localDb.get('orderItems', depId).catch(() => null),
                localDb.get('goals', depId).catch(() => null),
                localDb.get('goalRequests', depId).catch(() => null),
              ]);
              entityExistsLocally = Boolean(
                existsInDays ||
                existsInOrders ||
                existsInItems ||
                existsInCustomers ||
                existsInDevices ||
                existsInGoals ||
                existsInGoalRequests
              );
              entityExistenceCache.set(depId, entityExistsLocally);
              onDiagnostic?.({ stage: 'dependency.local_entity_lookup.complete', commandId: id, dependencyId: depId, candidateIndex: candidateIndex + 1, candidateCount: candidates.length, dependencyIndex: dependencyIndex + 1, dependencyCount: deps.length });
            }

            if (!entityExistsLocally) {
              // Only CREATE_ORDER requires its day to be created/opened first.
              // Day-wide operations such as RENUMBER_DAY_ORDERS target an existing day;
              // a historical failed command on that day must not masquerade as a missing
              // day-creation prerequisite.
              const candidatePayload = (candidate.payload || {}) as any;
              const referencedBusinessDayId = candidatePayload.dayId || candidatePayload.day_id ||
                candidatePayload.businessDayId || candidatePayload.business_day_id;
              const isDayDep = typeof referencedBusinessDayId === 'string' && referencedBusinessDayId === depId;
              const isOrderDep =
                (candidate.commandType === 'ADD_ORDER_ITEM' || candidate.aggregateType === 'order_items') &&
                (candidate.payload as any)?.orderId === depId;
              const isItemDep =
                (candidate.commandType === 'DELIVER_ORDER_ITEM' || candidate.commandType === 'CANCEL_ORDER_ITEM' || (candidate.payload as any)?.itemId || (candidate.payload as any)?.orderItemId) &&
                ((candidate.payload as any)?.itemId === depId || (candidate.payload as any)?.orderItemId === depId);
              const payload = (candidate.payload || {}) as any;
              const isExplicitDep =
                candidate.dependencyCommandId === depId ||
                candidate.dependencyCommandIds?.includes(depId) ||
                candidate.dependencies?.includes(depId) ||
                payload.dependencyCommandId === depId ||
                (Array.isArray(payload.dependencyCommandIds) && payload.dependencyCommandIds.includes(depId)) ||
                (Array.isArray(payload.dependencies) && payload.dependencies.includes(depId)) ||
                payload.dependsOn === depId ||
                (Array.isArray(payload.dependsOn) && payload.dependsOn.includes(depId));

              if (isDayDep || isOrderDep || isItemDep || isExplicitDep) {
                unsatisfied.push(depId);
              }
            }
          }
        }
      }

      onDiagnostic?.({ stage: 'candidate.complete', commandId: id, candidateIndex: candidateIndex + 1, candidateCount: candidates.length, dependencyCount: deps.length });
      if (unsatisfied.length === 0) {
        ready.push(candidate);
      } else {
        blocked.set(id, {
          record: candidate,
          unsatisfiedDependencies: unsatisfied,
          reason: `Waiting for dependencies: ${unsatisfied.join(', ')}`,
        });
      }
    }

    onDiagnostic?.({ stage: 'scheduler.complete', candidateCount: candidates.length });

    // 4. Sort ready commands by priority descending, then createdAt FIFO
    const sortedReady = sortReadyCommands(ready);

    return {
      ready: sortedReady,
      blocked,
      cyclic,
    };
  }
}
