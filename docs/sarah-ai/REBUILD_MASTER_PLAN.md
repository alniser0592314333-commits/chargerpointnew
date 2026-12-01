# Sarah Agent Re-Architecture — Master Plan

**Status:** Active engineering plan; audit completed, implementation staged  
**Baseline:** `main` at `d049e1424c56ac6173ea8ebeec3b759bc11036b6`  
**Production:** Supabase project `ydhcyamtgioyrxfarkwk`; `sarah-ai-chat` ACTIVE v47, JWT verification enabled; `sarah-ai-voice` ACTIVE v4, JWT verification enabled  
**Constraints:** Preserve free-tier compatibility where practical; no broad permission weakening; no production business-data mutations as part of refactoring.

## Product objective

Turn Sarah into a dependable, bilingual (Arabic/English), account-scoped operational assistant for ChargerPointNew. The LLM is the language and planning layer. The application server and database remain authoritative for identity, permissions, business rules, financial truth, idempotency, execution outcomes, and task completion.

Success means a user can submit a normal or compound request, see immediate honest acknowledgement and live progress, interrupt or amend the work, and receive a final answer backed by verified database evidence. A temporary network/provider failure must not silently lose a request or repeat a completed financial action.

## Verified baseline (2026-12-01)

- The latest main commit is `d049e1424c56ac6173ea8ebeec3b759bc11036b6`; PR #424 is merged.
- Production `sarah-ai-chat` is ACTIVE version 47 with JWT verification enabled. `sarah-ai-voice` is ACTIVE version 4 with JWT verification enabled.
- The current architecture already includes permission-filtered capabilities, durable task checkpoints, step history, task continuation, fast-read routing, a capability router, task planning, checkpoint sanitization, and provider overload fallback. This is an evolution, not a blank-slate rewrite.
- Current chat requests still use a request/chunk model. Recent production edge logs include Sarah chat POSTs taking about 19.9s and 31.0s (HTTP 200/202 respectively), while subsequent progress polls are typically around 150–450ms. This means a fast progress poll is not proof the model/tool execution itself is fast.
- The Edge Function calls Gemini through direct HTTP `generateContent`; the request path has a 120s internal deadline and a 45s per-call ceiling. The current client gets a fresh auth token before sending and uses HTTP requests for progress. There is no guaranteed permanently warm Edge Function or guaranteed persistent upstream Gemini session on the current free-tier hosting.
- The app already has local message queue/status concepts and the Sarah page already has waveform-related state. The next UI pass must improve the visual system and the lifecycle semantics, not discard existing account isolation, offline queueing, or voice-call paths.
- Existing architecture notes in `docs/architecture/sarah-ai-engine-v2.md` define the correct long-term separation: planner, validator, scheduler, executor, evidence ledger, completion gate, and event monitor. This plan turns that target into release gates.

## Non-negotiable business and security rules

1. Every request and task is bound to the authenticated user, active account, session, permission epoch, and stable request/task ID.
2. Super Admin retains the existing approved full-access behavior. Ordinary admins receive only their current account permissions, checked live by the server and again by database RPCs. Customers/public sessions remain restricted.
3. A new customer or payment is created only when the user's intent to create/register it is clear and explicit in ordinary language. Do not require one magic phrase; handle spelling errors and colloquial wording semantically. If intent is ambiguous, ask.
4. Adding a device to an order without a specified type defaults to Xiaomi. If the user names a type, resolve that type. Correct obvious spelling mistakes only when the catalog match is unambiguous. If no reliable match exists, ask the user; never invent a catalog item or silently create one.
5. Creating or editing catalog entries requires explicit catalog-management intent. An order request must only select existing catalog items and prices.
6. Money, balances, payment status, delivery, cancellation, customer creation, permissions, and catalog writes are executed through authorized database capabilities. The model never calculates authoritative balances or claims success without postcondition evidence.
7. BIN/PIN values are collected only in the secure UI and are bound to the exact actor/session/action/nonce. They must never be sent to the model, stored in conversation memory, task checkpoints, or diagnostic logs.
8. Every write uses a stable idempotency/action key. Unknown outcomes are reconciled before any retry. Successful steps are never replayed just because a later step failed.
9. User interruption is first-class: stop/cancel is explicit and safe; amendments are attached to the running task with ordering and audit; unrelated new messages can start a separate task without corrupting the active one.
10. Memory can improve interpretation and tool selection but cannot grant permissions, override current catalog data, or replace fresh reads for mutable business facts.

## Target experience

### Composer and voice
- Premium rounded, adaptive composer with a multiline textarea. Enter inserts a newline; send is a separate up-arrow action. Composer grows to a bounded height and then scrolls.
- Mic is an outlined icon and can dictate while text already exists. Transcription is merged into the draft with a separator, never silently overwriting user text.
- When the draft is empty, show the voice-conversation action. Hide that action while text exists, while recording, or while a voice call is active.
- Recording replaces the normal text entry area inside the same composer with a live amplitude waveform. Keep cancel (X), stop/transcribe, and send-now actions visually distinct and consistently placed.
- Stop transcribes into the editable draft; send-now transcribes then sends; cancel discards. Voice call and existing message playback remain independent.
- Arabic RTL and English LTR; light and dark themes; responsive Android WebView and browser behavior; accessible labels and reduced-motion fallback.

### Conversation and task progress
- User and assistant messages align to the active language direction.
- A queued message shows a subtle animated send-state label under the message until server acknowledgement confirms durable acceptance. Animation is never presented as proof of delivery.
- The server acknowledges durable acceptance quickly with a request/task ID. The UI then shows live progress events below the user's message, as plain text on the opposite side, with no progress card or decorative icon.
- Progress steps are human-readable, localized, incremental, and derived from server task events, not fabricated by the model. Final assistant message replaces transient progress.
- Failure is explicit and offers retry/resume only when safe. "Yes, retry" resumes only failed/not-executed steps; "No" closes/cancels the task. A new unrelated message is not blocked by an older failed task.
- Stream final answer text progressively where supported, while clearly distinguishing draft tokens from verified final outcomes. For financial/mutating tasks, only verified outcome statements are shown as final.

## Target backend architecture

`Composer/Outbox → Durable Request Acceptance → Identity + Live Permission Snapshot → Intent/Plan → Plan Validation → Dependency Scheduler → Capability Executor → Database/RPC → Step Evidence Ledger → Completion Gate → Streaming Response Composer`

- Durable request acceptance is separate from model execution. The user should receive a truthful acknowledgement as soon as the request is safely stored.
- The task engine is resumable and event-driven. Progress is read from a durable event stream/journal, not inferred from repeated whole-task snapshots alone.
- The planner can interpret colloquial Arabic/English, spelling mistakes, follow-ups, corrections, and compound tasks. The server validates every selected capability, prerequisite, permission, risk level, explicit-intent rule, and confirmation requirement.
- Independent safe reads may run concurrently with bounded concurrency. Writes are serialized when they share a customer/order/account/financial aggregate.
- Each step has stable ID, state, attempts, timing, result classification, evidence reference, and retry policy. Use a typed failure taxonomy with `NOT_STARTED`, `NOT_EXECUTED`, `CONFIRMED_SUCCEEDED`, and `UNKNOWN` outcomes.
- A completion gate checks required reads and authoritative write postconditions. Model prose is not proof.
- Use streaming (SSE or an equivalent supported transport) for progress and answer tokens where compatible with the deployed Supabase Edge runtime. Retain durable polling/reconnect as fallback. Do not assume an Edge Function can be kept permanently warm or a provider connection can be held open indefinitely on a free tier.
- On conversation open, perform a lightweight authenticated readiness handshake: validate session/account/permission epoch and fetch compact conversation context. Do not make a paid Gemini call merely to "warm" the model. Reuse short-lived safe context within the server isolate when possible, but always revalidate security-sensitive state.
- Provider routing is adapter-based. Keep Gemini as the current provider until comparative tests justify a change. A free alternative is not automatically better or reliable; test latency, Arabic quality, tool calling, availability, data handling, and rate limits before switching. Use bounded provider failover for transient availability failures only, not for every semantic or permission error.
- Add request correlation IDs and privacy-safe timings for client queue, auth refresh, acceptance, context load, planner/model, each tool, checkpoint, progress delivery, and finalization. Never log prompt contents, customer PII, BIN/PIN, API keys, or full tool arguments/results.

## Sarah learning memory

Build a bounded, tenant/account-scoped memory system with separate stores:
- **Preference memory:** confirmed stable user preferences and operating defaults.
- **Workflow memory:** successful task patterns, dependency order, and capability sequences, stored as abstract recipes rather than customer data.
- **Vocabulary memory:** catalog aliases, common Arabic colloquialisms, and confirmed spelling corrections.
- **Recovery memory:** safe resumable task position and last verified step; this belongs to task state, not general semantic memory.

Memory lifecycle:
1. Extract candidate learning from completed interactions.
2. Store only after validation; user corrections are authoritative for vocabulary/preferences, not permissions.
3. Scope to account and actor as appropriate, with explicit retention/clear controls.
4. Retrieve a small relevant subset for similar requests.
5. Validate against live catalog, permission, and business state every time.
6. Record usefulness/success metrics and decay or remove stale patterns.
7. Never store PIN/BIN, passwords, secrets, sensitive customer financial records, or raw conversation transcripts as reusable memory.

## Delivery phases and acceptance gates

### Phase 0 — Baseline and instrumentation
- Capture current client/service/Edge Function flow, deployed function version, migration state, task lifecycle, provider config, and recent timing distributions.
- Add/verify safe per-stage correlation and duration events before making latency claims.
- Establish reproducible tests for first message after app open, first message after idle, voice transcription, one-step read, compound read, multi-step write with confirmation, interruption, resume, network loss, and account switch.
- Gate: every request can be traced end-to-end by request/task ID without sensitive payload logging.

### Phase 1 — Premium conversation UI
- Redesign header, messages, composer, status animation, waveform, dictation, voice-call action, progress text, and responsive bilingual themes.
- Preserve existing local outbox, conversation cursor/archive, account switch cleanup, BIN confirmation, voice call, and sent-audio playback.
- Gate: UI/component tests for RTL/LTR, light/dark, keyboard newline, growing textarea, dictation with existing text, cancel/stop/send-now recording paths, offline queue, and no duplicated messages.

### Phase 2 — Durable acceptance and live progress transport
- Separate durable request acceptance from execution.
- Add task event journal and a streaming channel (SSE if proven compatible) with reconnect/replay cursor. Polling remains fallback, not primary.
- New user message can be accepted while another task is running; it is assigned its own task ID unless explicitly attached as an amendment/interrupt.
- Gate: drop network after acceptance, reconnect, recover exact task/progress; no duplicate task creation on retry.

### Phase 3 — Deterministic task execution and recovery
- Audit and unify capability manifest, planner, dependency DAG, scheduler, checkpoint, evidence ledger, and completion gate.
- Fix inconsistent step outcomes, stale RUNNING tasks, checkpoint bounds, missing prerequisites, and race conditions.
- Add explicit cancel, pause, amend, resume, retry and reconcile operations with server-enforced state transitions.
- Gate: compound tasks resume from exact last verified step; ambiguous writes reconcile before retry; failures do not erase successful work.

### Phase 4 — Business-rule and semantic reliability
- Add tests for explicit customer/payment creation intent, default Xiaomi, fuzzy catalog alias resolution, typo handling, no catalog hallucination, and explicit catalog management.
- Confirm current permission projection and DB enforcement for every capability.
- Gate: negative tests prove no unintended customer/payment/catalog creation; positive tests prove clear natural-language intent works without a magic phrase.

### Phase 5 — Account-scoped learning memory
- Add validated workflow/vocabulary/preference memory and retrieval.
- Memory never substitutes fresh reads or authorization.
- Gate: repeated similar requests use the appropriate learned recipe with fewer planning calls, while changed permissions/catalog entries override memory immediately.

### Phase 6 — Provider resilience and latency optimization
- Compare Gemini with candidate providers only using controlled test prompts and actual account workload; keep API keys server-side.
- Implement provider adapters, per-model timeout/rate-limit handling, circuit breaker, jittered backoff, and safe failover. Do not retry non-retryable errors or duplicate tool side effects.
- Measure cold/first request, warm request, provider generation, and tool execution separately.
- Gate: publish p50/p95 latency and success/error rates by stage. No claim of instant response; target immediate durable acknowledgement and first progress feedback, then reduce model/tool time based on measured bottlenecks.

### Phase 7 — Production rollout and APK
- Run CI, database security tests, task replay/idempotency tests, and visual interaction checks.
- Deploy migrations and Edge Functions in dependency order; verify active versions and postconditions.
- Build a signed Admin APK from the exact merged main SHA; test on the user's Android device.
- Gate: smoke tests pass for Arabic/English, light/dark, text, dictation, voice call, one-step reads, compound tasks, BIN-protected action, cancel/resume, offline/reconnect, and account switching.

## First implementation slice

1. Preserve the current merged baseline and create this work on a dedicated feature branch.
2. Finish a read-only audit of the current page/service/Edge Function timing and task state transitions.
3. Add regression tests around request acceptance, progress events, message queue, and explicit business intent before changing behavior.
4. Implement the composer and message rendering as isolated components, then wire into the existing Sarah page without changing backend semantics.
5. Only after the UI slice passes, begin the durable event transport and execution-state refactor.

## Release discipline

- Do not merge a phase with failing tests.
- Do not deploy an Edge Function or apply a database migration merely because code compiles.
- Do not change provider/model defaults without benchmark evidence and cost/rate-limit review.
- Do not change existing customer/order/payment records during refactoring.
- Every deployment must identify the exact main SHA, migration names, Edge Function version, and APK artifact.
