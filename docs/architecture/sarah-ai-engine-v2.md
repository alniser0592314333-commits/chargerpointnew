# Sarah AI Engine v2 — Architecture and Migration Plan

**Status:** Proposed architecture; staged implementation in progress  
**Date:** 2026-11-29  
**Scope:** Sarah's authenticated admin agent in ChargerPointNew  
**Constraints:** Keep the existing Supabase/Vercel free-tier footprint; no paid infrastructure; no production business-data mutations during the refactor.

## 1. Executive decision

Sarah must be treated as a deterministic, permission-constrained workflow engine with an LLM as a planner and language interface — not as a prompt that happens to call database tools.

The LLM may interpret language, propose a plan, choose among registered capabilities, and compose a response. It must never be the authority for identity, permissions, database truth, financial arithmetic, mutation success, idempotency, or task completion. Those are server/database responsibilities.

The target execution path is:

`Request Adapter → Identity & Live Permission Context → Structured Plan → Plan Validator → Dependency Scheduler → Capability Executor → Database/RPC → Evidence Ledger → Completion Gate → Response Composer`

Every stage has a typed contract, a durable task checkpoint, and a testable failure mode.

## 2. Verified current baseline

The following was inspected directly in the repository and the connected Supabase project:

- Production `sarah-ai-chat` is **ACTIVE version 22** with JWT verification enabled.
- The current Edge Function entry point was 3,638 lines before the first extraction in this branch.
- The capability registry contains **57 unique capabilities**. The executor currently has a matching dispatch branch for each registered capability; there is no observed name-level registry/dispatcher gap.
- Capability declarations, read-only classification, prerequisite maps, and BIN-protected classification were previously spread through the entry point. This branch begins extracting them into `capabilityRegistry.ts`.
- The request path already validates the authenticated user and session, loads current permission context, filters tools by permission, and relies on database RPCs to re-check permissions. Provider-secret and durable-task operations use service-role-only RPCs.
- `sarah_ai_consume_my_quota` currently returns `allowed: true, unlimited: true`; the 2-model-call and 8-tool-execution limits are per Edge Function chunk, not hourly/daily admin quotas. The UI polls durable continuations.
- Task checkpoints are bound to user + auth session + request ID and use optimistic version checks. They expire after seven days, with a daily `pg_cron` cleanup job.
- The task history journal stores capability names and outcome labels, but not a structured failure taxonomy or step-level verification evidence. The final completion checkpoint currently omits `resultsByIndex` and the successful-read set, so the completed record is not a durable proof of every step's outcome.
- The execution path and partial-progress formatter do not use one shared result classifier: the formatter checks an `error` field, while the success boolean does not. This is a concrete consistency risk.
- In the last seven days, the task table showed 55 tasks: 47 completed, 3 failed with `FRESH_DATABASE_READ_NOT_VERIFIED`, 4 still marked `RUNNING`, and 1 waiting for confirmation. Some RUNNING records had not been updated since 27 November. They must be reconciled before any retry; this refactor will not mutate or auto-resume them.
- The current fresh-read policy still classifies user text using Arabic/English regular expressions. This is the root architectural weakness behind the repeated negation/synonym failures.
- The server emits error codes that are not all represented in the client message map. At least these five were missing when compared: `FRESH_DATABASE_READ_NOT_VERIFIED`, `FRESH_DATABASE_READ_PERMISSION_REQUIRED`, `LOCAL_SMS_REQUIRED`, `PAYMENT_ALLOCATION_AUDIT_INPUT_INVALID`, and `PAYMENT_ALLOCATION_REPAIR_INPUT_INVALID`.
- The client has a generic fallback that hides unknown server codes behind “unclassified error”. Error coverage is not enforced as a contract.
- Financial allocation audit/repair already has valuable safeguards: it computes payment totals, allocated totals, unallocated credit, recognized due items, authoritative balance, invalid allocations, and payment-status mismatches. Repair locks the customer, payments, orders, and items and plans FIFO allocations. This logic is to be preserved and tested, not replaced with LLM arithmetic.
- The financial reconciliation run table currently has no rows; its only detected code reference is in the repair path. Operational observability needs an explicit, privacy-safe event journal.
- Supabase advisors report broad existing findings (RLS-enabled tables with no direct policies, SECURITY DEFINER RPC exposure, unindexed foreign keys, duplicate/unused indexes, and public-schema extensions). These findings require targeted review; they are not proof that every listed object is exploitable. Sarah's RPCs must be tested individually, and broad grants/policies must not be changed blindly.
- No production customer, order, payment, balance, or allocation data was changed during this audit.

## 2.1 Model-led intelligence and open-ended language understanding

Sarah is not intended to be a command parser or a collection of phrase-to-action rules. Gemini is the semantic reasoning and planning engine: it interprets colloquial Arabic and ordinary conversation, infers the user's goal, decomposes compound requests, chooses relevant capabilities from their declarations, evaluates returned evidence, and decides what to do next. The capability registry describes the actions the application can safely perform; it is not a grammar that limits what the model may understand or reason about.

The request path must therefore use Gemini function calling in `AUTO` mode. Text keyword matching must not force a tool call, suppress a tool call, decide which facts the user intended to request, or act as the completion authority. The model decides whether a tool is useful. The server independently validates every proposed call against the live identity, permission context, capability contract, prerequisites, secure-confirmation policy, and database invariants. For mutable application facts, the model is instructed to obtain fresh evidence rather than rely on chat history or memory.

**Implemented in PR #386:** removed the request-path fresh-read regex gate and changed initial Gemini tool selection to `AUTO`; added an explicit model autonomy contract for colloquial Arabic, paraphrases, implied references, corrections, and compound requests. This is a first-stage change, not a claim that the complete evidence-ledger and completion-gate migration is finished. The existing durable task, capability, permission, and database safety boundaries remain in place. The request now carries bounded recent conversation context for semantic reference resolution, and The generation-config helper requests `thinkingLevel: HIGH` only for model families whose API explicitly supports it; Flash-Lite keeps its minimal default, while Gemini 4 Hydrogen/Neon retain their model-defined high default. The saved output-token ceiling remains authoritative and is not silently increased.

## 3. Current failure modes to remove

### 3.1 Text-derived mandatory reads

A regex over the user's natural-language message decides which read groups must have succeeded. This is inherently brittle for Arabic dialect, negation, paraphrases, mixed requests, and follow-ups. It also duplicates domain intent already represented by capability calls and prerequisite maps.

**Target:** remove free-text keyword matching as an authorization/completion mechanism. The model proposes a structured plan and capabilities. The server validates the plan against a typed registry. Every factual response claim must cite successful, current evidence records. A claim without evidence is rejected or converted into a clarification, never presented as a database fact.

### 3.2 Distributed capability policy

Tool declarations, read-only sets, prerequisite maps, permission groups, secure-confirmation sets, and executor branches can drift independently.

**Target:** one capability manifest per capability, containing:
- stable name and input/output schema;
- domain and operation class (read, write, external side effect);
- required permission groups;
- prerequisite capabilities and dependency rules;
- risk tier and confirmation policy;
- idempotency scope and stable action-key strategy;
- timeout/chunk behavior;
- authoritative postcondition verifier;
- response/evidence sensitivity classification.

The model sees only declarations derived from this manifest. The server scheduler, executor, and tests use the same metadata. Database RPCs remain the final permission authority.

### 3.3 Ambiguous task completion

A tool call being requested, a transport response being HTTP 200, or an LLM saying “done” is not proof that a business operation succeeded.

**Target:** every step has an explicit state and evidence:
- `PENDING`
- `READY`
- `RUNNING`
- `SUCCEEDED_VERIFIED`
- `FAILED_NOT_EXECUTED`
- `BLOCKED_PERMISSION`
- `WAITING_FOR_USER_INPUT`
- `WAITING_FOR_SECURE_APPROVAL`
- `OUTCOME_UNKNOWN`
- `SKIPPED_DEPENDENCY`

A task can be `COMPLETED` only when every required step is verified or explicitly resolved as a user-approved skip. `OUTCOME_UNKNOWN` is never silently retried. It first runs a reconciliation read using the stable action ID.

### 3.4 Error-code drift

Every failure must be a typed, stable contract, not an arbitrary string. The contract must include:
- `code`, `category`, and `stage`;
- `retryable` and `retry_after_ms`;
- `execution_outcome` (`NOT_STARTED`, `NOT_EXECUTED`, `CONFIRMED_SUCCEEDED`, `UNKNOWN`);
- safe Arabic user message;
- safe next action;
- correlation ID, task ID, and step ID (internal diagnostics only).

The UI must not translate an unknown server code into an uninformative generic message. A contract test must compare all server-produced codes with the shared catalog. Raw SQL/provider errors, secrets, BIN/PIN, prompts, and tool arguments must never be returned as user-facing diagnostics.

### 3.5 Completion is currently coupled to the model's final response

The current terminal path checks that the answer is non-empty and that text-derived fresh-read groups were satisfied, then checkpoints the task as `COMPLETED`. It does not run a general step-outcome gate proving that every requested mutation has an authoritative postcondition. The final checkpoint also omits the full `resultsByIndex` and successful-read evidence set that were available during execution.

There is also a classification mismatch: partial-progress formatting treats an `error` field as failure, while the execution path's `succeeded` boolean currently checks only `ok !== false` and `success !== false`. A result carrying an error string without either false flag can therefore be classified differently by the two paths.

**Target:** separate `task terminal state` from `business outcome`. This branch begins the correction by persisting a compact, redacted step ledger, classifying explicit positive/negative/unknown outcomes consistently, and recording an `executionOutcome` separate from the terminal chat status. The next phase must add authoritative postcondition evidence for high-risk writes. The completion gate must ultimately reject business success unless all required reads and writes have valid evidence. A task may terminate with `PARTIALLY_COMPLETED` or `FAILED` while still returning a useful report; a response being generated is not equivalent to the business task succeeding.

### 3.6 Weak operational visibility

The current task journal is useful for step names/status but cannot answer “why did this step fail?” in a structured way. HTTP Edge logs do not prove which capabilities executed.

**Target:** append-only, privacy-safe task events with correlation/task/step IDs, capability name, transition, error code, execution certainty, attempt, duration, provider/model metadata, and permission epoch. Do not store raw prompts, customer records, tool arguments/results, phone numbers, BIN/PIN, passwords, or API keys in this event journal.

## 4. Target component boundaries

| Component | Responsibility | Must not do |
|---|---|---|
| Request adapter | Validate request envelope, stable request ID, session binding, channel metadata | Infer permissions from client payload |
| Identity & permission context | Verify JWT, active account/session, role, live permission epoch | Trust history or model claims |
| Intent planner | Turn Arabic/English request into a structured task proposal and clarifications | Execute SQL or decide authorization |
| Plan validator | Validate schema, registered capabilities, dependencies, risk, user intent, and explicit constraints | Accept arbitrary tool names/RPCs |
| Capability manifest | Single source for schema, permissions, prerequisites, confirmation, idempotency, and verifier | Store secrets |
| Dependency scheduler | Run independent reads safely, then dependent mutations in deterministic order; checkpoint each step | Replay successful steps |
| Capability executor | Invoke only approved RPCs with actor/session/request IDs | Let Gemini choose arbitrary RPC names |
| Database | Enforce RLS/RPC guards, business invariants, transactions, idempotency, and financial correctness | Trust LLM arithmetic |
| Evidence ledger | Record successful read/mutation evidence and version/timestamp references | Treat conversation history as evidence |
| Completion gate | Verify all required steps and postconditions before task completion | Trust generated prose as proof |
| Response composer | Produce concise Arabic outcome from verified evidence | Invent IDs, amounts, statuses, or successful outcomes |
| Event monitor | Aggregate privacy-safe task/step/error/latency events and stale-task alerts | Persist secrets or raw business payloads |

## 5. Execution rules

### Read operations
1. Resolve the target from exact code/ID or a database lookup.
2. If a lookup is ambiguous, stop and ask for disambiguation.
3. Read the required domain data in the current task; prior chat answers are never evidence.
4. Preserve source timestamp, entity version, scope, truncation flags, and read capability in the evidence record.
5. The response composer may use only evidence that belongs to this task and is still valid for the relevant entity version.

### Mutations
1. Validate explicit user intent and capability permissions.
2. Resolve all target entities through prerequisite reads.
3. Validate the plan and business preconditions.
4. Obtain secure confirmation when required. BIN/PIN is collected only in a dedicated secure UI, bound to actor + session + exact action hash + expiry + one-time nonce. It is never sent to Gemini, transcript history, logs, or general task state.
5. Execute the canonical database RPC with a stable per-step idempotency key.
6. Save the result and checkpoint before moving to the next step.
7. Read back the authoritative postcondition for high-risk operations (money, payment approval, order delivery/cancellation, permissions, account status).
8. If transport fails after a write may have reached the database, mark `OUTCOME_UNKNOWN` and reconcile by action ID; never blindly repeat the write.

### Compound requests
- Build a dependency DAG.
- Parallelize independent, read-only calls where safe.
- Run writes sequentially when they share an entity, account, order, or financial aggregate.
- If one step fails, continue only independent steps that remain safe.
- Preserve verified successes and run only failed/not-executed steps on explicit retry.
- A secure confirmation blocks only its protected step; unrelated safe steps may continue.
- Return a structured summary of succeeded, failed, blocked, skipped, and pending steps.

## 6. Financial correctness contract

All monetary values are integer ILS minor units (100 minor units = ₪1). The database remains authoritative.

For a payment/allocation audit, verify:
- payment total;
- total allocated amount;
- unallocated remainder/credit;
- recognized outstanding item amounts;
- authoritative ledger balance;
- allocations do not exceed a payment or an item charge;
- payment, customer, order, and order-item ownership agree;
- cancelled/unrecognized items are not allocated;
- payment status matches actual allocation coverage.

Automatic allocation repair is allowed only for the database's explicitly safe classification. Preserve excess credit when there is no valid due item. Never invent an order/item to consume credit. For allocation-only repairs, verify the authoritative ledger balance is unchanged. For an actual credit top-up, verify the new ledger entry, resulting balance, and idempotency record after the transaction.

The LLM may explain verified totals but must never calculate or decide financial allocations.

## 7. Durable task lifecycle and recovery

Extend the existing durable task checkpoint design rather than replacing it with client-only state:
- server-owned task/step identity;
- actor + auth-session binding;
- lease owner and heartbeat;
- optimistic checkpoint version;
- explicit task and step state machine;
- per-step idempotency and outcome certainty;
- safe pause/resume on approval or clarification;
- stale-task detector and recovery policy;
- retention/cleanup that does not delete unresolved financial or security events.

A task left in `RUNNING` beyond its lease is marked stale for reconciliation, not automatically replayed. Old tasks from the current database audit are deliberately left untouched until their last confirmed actions are reconciled.

## 8. Future customer requests while the admin is offline

This is a separate event-driven workflow, not an attempt to keep the current chat Edge Function running while a phone is offline.

1. Customer submits a request (for example, full account statement access or password reset).
2. Supabase stores a durable server-side request with a unique ID, customer identity, type, minimal payload, status, expiry, and audit trail.
3. The server emits a notification/outbox event and sends a push notification through the existing push infrastructure.
4. If the admin device is offline, the request remains pending on the server; it is not lost.
5. When the admin reconnects, Sarah fetches the pending request from the server, checks current admin permissions, presents the exact request, and asks for the required approval.
6. Approval/rejection is an authenticated, idempotent database transaction. Sensitive actions use a separate secure confirmation if policy requires it.
7. The customer receives a status notification. Password resets use a short-lived, single-use reset flow; Sarah never reads or sends the customer's current password.

The existing customer history access request, account reset request, customer portal event, and push foundations should be reused after their contracts are audited. No customer request should be authorized solely by Gemini.

## 9. Voice-ready design

Voice is an input/output adapter over the same task engine:
- speech-to-text produces a user message;
- the same planner, permission gate, capability registry, scheduler, confirmation flow, and evidence rules apply;
- spoken confirmation must identify the exact action and target;
- text and voice share the same task ID and idempotency behavior;
- text-to-speech reads only the verified final response.

Voice must never create a separate privileged execution path.

## 10. Free-tier operating model

Keep the existing Gemini provider configuration and Supabase Edge Functions/Postgres/pg_cron model initially. Use durable chunks and database checkpoints to respect Edge Function runtime ceilings. Do not add paid queues, paid observability services, AI Gateway spend, or paid Vercel plans as part of this work. If a later workload exceeds free-tier limits, document measured evidence before proposing any infrastructure change.

## 11. Staged implementation

### Phase A — Stabilize contracts and extract policy (in progress)
- Extract the capability declarations and policy maps from the monolithic entry point.
- Add a shared typed error catalog and a contract test covering every server-produced error code.
- Add a shared step-result classifier and tests for failed, deferred, waiting-confirmation, explicit RPC success, and unknown outcomes.
- Persist a redacted step ledger across model continuations and in the historical journal, including waiting-confirmation and unknown counts.
- Close secure-confirmation tasks before returning a successful response; retain only a compact confirmation summary on terminal completion.
- Resume local manual-sync handoffs by injecting the device result into the saved function-call response instead of re-running the handoff. Mark client-reported sync/SMS results as unverified; an SMS submission is not proof of carrier delivery.
- Preserve existing database permission checks and task idempotency.
- Add regression tests for Arabic negation, mixed intent, ambiguous customers, and tool/result contract mismatches.

### Phase B — Structured plans and evidence (in progress)
- Build a server-validated execution-plan object from every Gemini capability-call batch before any tool executes. The plan records stable step IDs, read/write/external operation class, secure risk tier, prerequisite dependencies, missing prerequisites, and deterministic execution order; it contains no raw arguments or tool results.
- Require complete prerequisite-policy coverage for every registered mutation capability and reject unknown, disabled, duplicate-step, or invalid-dependency plans before execution.
- Keep the existing text-derived fresh-read guard only as a temporary compatibility safety net in this subphase. Remove it only after the structured intent contract and evidence-backed response gate are in place and regression-tested.
- Add evidence records for reads and writes.
- Reject final data claims without current evidence.
- Keep model-generated plans untrusted until validated.

### Phase C — Deterministic task engine
- Move scheduling, checkpoint transitions, secure approval, idempotency, and recovery into dedicated modules.
- Separate terminal task status from business outcome and persist a compact step/evidence ledger at completion.
- Introduce explicit `OUTCOME_UNKNOWN` reconciliation.
- Ensure all compound tasks resume without repeating confirmed writes.

### Phase D — Financial verifiers and monitoring
- Add read-after-write verification for top-ups, payments, allocation repair, and order/payment status.
- Add privacy-safe task event journal and stale-task monitoring.
- Add integration tests against disposable fixtures; no production financial mutations.

### Phase E — Event-driven customer requests
- Server-side request queue, outbox, admin push, approval, expiry, and audit.
- Reuse for statement access and password-reset workflows.

### Phase F — Voice adapter
- Connect speech input/output to the same task engine and secure confirmation UX.

## 12. Release gates

No phase is production-ready until:
- all registered capabilities have a schema, permission policy, prerequisite graph, risk/confirmation policy, idempotency strategy, and postcondition verifier;
- all server error codes have a safe client catalog entry or an explicit protocol-level handler;
- every live-data claim is backed by a successful current read;
- every successful mutation has an authoritative verified result;
- retries cannot repeat successful writes;
- session expiry or permission revocation stops subsequent steps;
- financial invariant tests pass, including credit remainder preservation and unchanged ledger balance after allocation-only repair;
- BIN/PIN/API keys/passwords are absent from Gemini payloads, conversation history, task events, and diagnostics;
- task recovery handles stale and unknown outcomes without blind replay;
- Arabic dialect, negation, mixed, compound, ambiguous, and follow-up test suites pass;
- the deployment diff contains no unintended customer/payment/order data changes.

## 13. Non-goals for this refactor

- No change to existing customer balances, payments, allocations, orders, goals, or admin permissions.
- No broad RLS or SECURITY DEFINER grant changes based only on advisor counts.
- No removal of server-side permission checks in favor of prompt rules.
- No paid infrastructure upgrade.
- No APK update unless a later phase requires a client contract/UI change.
