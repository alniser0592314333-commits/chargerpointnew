# Sarah Personal Agent — Master Rebuild Plan

**Baseline:** main `d049e1424c56ac6173ea8ebeec3b759bc11036b6`  
**Status:** Phase plan created; implementation audit in progress  
**Production Supabase:** `ydhcyamtgioyrxfarkwk`  
**Current chat Edge Function:** `sarah-ai-chat`, active version 47  
**Current voice Edge Function:** `sarah-ai-voice`, active version 4

## Mission

Build Sarah as a reliable, bilingual personal assistant inside ChargerPointNew, with a polished chat experience, optional native Android presence, durable resumable task execution, validated learning memory, and transparent diagnostics. The language model is not the authority: server/database permissions and business rules remain authoritative.

## Product requirements (acceptance baseline)

### A. Chat identity and visual system
- Header shows a living Sarah avatar and name, plus a small dropdown arrow for assistant/presence/settings choices.
- Avatar is an animated circular orb, not a static stock portrait. Idle state has subtle organic motion; while Sarah speaks, a responsive soft smoke/energy waveform reacts to audio amplitude; while listening/processing it has distinct states.
- Composer is a premium rounded multiline surface: Enter inserts a newline, explicit up-arrow sends, grows to a bounded height, supports Arabic RTL and English LTR and both light/dark themes.
- Mic dictation works with an existing text draft and appends transcript without replacing typed text.
- Empty composer shows voice-conversation action; hide it while text exists or a recording/call is active.
- During voice-note recording the composer itself becomes a live waveform with cancel, stop-to-transcribe, and send-now actions. Stop inserts editable transcript; send-now transcribes and submits; cancel discards.
- User message shows an animated "sending" shimmer only until durable server acceptance. Never present an animation as proof of delivery.
- Progress appears as plain localized lines below the relevant user message, without a card/icon. Final answer replaces transient progress. Assistant final messages have Sarah avatar identity; progress lines do not.
- Premium responsive layout; accessible controls, reduced-motion support, focus/keyboard behavior, no duplicated messages.

### B. Sarah presence / floating assistant
- Inside the app: draggable dock/orb can remain available across app pages; tapping expands a compact composer with text, voice-note, and voice-call controls. Tapping again collapses to orb. Position is bounded to the viewport and persisted locally per device.
- Native Android outside-app bubble is a separate optional phase. It requires Android overlay permission and a native WindowManager/foreground-service implementation, explicit consent, persistent notification, and secure lifecycle handling. Do not claim web/PWA can draw over other apps.
- Background voice is not an always-on hidden microphone. Implement only explicit user-started listening with clear mic indicator, foreground service/notification and Android-supported lifecycle. Stop listening when the user stops it, permission is revoked, service is killed, or platform policy requires it. No covert recording.
- iOS/web limitations must be explained; do not promise cross-platform overlay/background microphone parity.

### C. Live voice connection
- Audit the exact token minting endpoint, token restrictions/expiry, Gemini Live model, SDK protocol, WebSocket lifecycle, microphone permission, audio context, network transitions, and event callbacks.
- Surface specific safe error codes (token unavailable/expired, permission denied, unsupported device, WebSocket close, provider overload, network loss, audio device failure) instead of replacing all errors with "check internet".
- Add bounded reconnect only for transient transport errors; refresh ephemeral token when expired; never loop indefinitely or silently restart microphone.
- Use server-minted short-lived credentials, least privilege, and never expose provider API keys in the client.
- Validate Arabic speech/transcription, interruptions, reconnects, Android WebView behavior, and cleanup.
- Add privacy-safe diagnostics with correlation IDs and timings, but never log audio, transcript content unless the user explicitly exports it, API keys, auth tokens, PIN/BIN, or customer financial data.

### D. Backend agent execution
- Durable acceptance: store the request under stable request/task IDs before slow model work; acknowledge immediately after durable acceptance.
- Execution engine: intent/plan → server validation → dependency graph → bounded scheduler → authorized capability executor → database/RPC → evidence ledger → completion gate.
- Every step has stable ID, dependency list, state, attempt count, start/end time, safe error code, and authoritative evidence reference.
- Distinguish NOT_STARTED, NOT_EXECUTED, CONFIRMED_SUCCEEDED, FAILED, WAITING_CONFIRMATION, and UNKNOWN. Unknown writes are reconciled before retry.
- Independent safe reads may run concurrently with bounded concurrency. Writes affecting the same customer/order/financial aggregate are serialized.
- Stream progress and answer text where transport supports it; persist progress events and replay after reconnect. Polling is fallback.
- Interrupt/amend/cancel/pause/resume/retry are explicit task operations. New unrelated messages can start a new task. An amendment is attached only when the user clearly refers to the active task.
- Failed task retry resumes only steps proven not executed/failed and never repeats confirmed successful financial writes.
- Final success requires database postcondition evidence, not LLM prose.

### E. Immutable business and security rules
1. Each task is bound to authenticated actor, account, session, permission epoch, and request ID.
2. Super Admin retains current authorized full-access behavior. Ordinary admins inherit their current live account permissions. Customer/public sessions remain restricted. DB/RPC checks remain final authority.
3. Customer creation and payment creation require clear explicit intent in natural language. No single magic phrase; tolerate ordinary spelling mistakes. Ambiguity means ask.
4. Add device with no specified type → default Xiaomi. If specified, resolve that device. Correct only unambiguous minor spelling errors. If unresolved, ask; never invent a catalog item.
5. Catalog writes require explicit catalog-management intent. Orders can only use existing catalog items and current catalog prices.
6. Balances, payments, delivery, cancellations, customer/order writes, permissions and catalog changes are server/database controlled. Model calculations are never financial truth.
7. PIN/BIN is collected only through secure UI and bound to actor/session/action/nonce. Never pass it to Gemini or store it in chat, logs, memory, or task checkpoints.
8. All mutations use stable idempotency keys; reconcile ambiguous outcomes before retry.
9. User interruption and correction must be respected without losing the active task's verified position.
10. Memory can improve interpretation and tool selection but cannot grant permissions or replace fresh reads.

### F. Learning memory
- Account/actor-scoped preference memory, workflow recipes, vocabulary/catalog aliases, and recovery state.
- Store abstract successful workflow patterns, not raw customer data or entire conversations.
- Candidate memory is created only after validated success or explicit user correction.
- Retrieve a small relevant set for similar requests; always revalidate against live permissions, catalog, and business state.
- Memory never stores PIN/BIN, credentials, secrets, or sensitive financial/customer records.
- Provide retention, correction and deletion controls; track whether retrieval actually improves latency/success.

### G. Diagnostics
- Add a developer diagnostics view with filters by time, request/task correlation ID, phase, status, error category, and provider.
- Show safe details: app build, Edge Function version, provider/model identifier, network class/online state, auth refresh duration, durable-acceptance time, model round-trip, per-tool duration, checkpoint duration, progress delivery, retry/reconnect counts, and sanitized error response.
- Separate user-facing explanation from developer diagnostics.
- Redact authorization headers, API keys, tokens, BIN/PIN, phone numbers, customer names, raw prompts, audio bytes, and sensitive tool payloads.
- Allow export of a redacted diagnostic bundle for development.

## Delivery phases

### Phase 0 — Baseline and observability
Read-only audit of client, voice, token endpoint, task gateway, production function versions, migration state, logs and Android release generation. Add/verify correlation IDs and timing boundaries. Reproduce cold-first request, idle-first request, compound task, voice connect, network loss, account switch.
**Gate:** end-to-end timings and error codes can identify the failing layer without logging sensitive content.

### Phase 1 — Premium chat and Sarah avatar
Extract dedicated components for SarahHeader/Avatar, MessageList/ProgressLine, AdaptiveComposer, WaveformRecorder and FloatingDock (in-app only). Preserve local outbox, message persistence, account switching, voice calls, voice-message playback, BIN flow and accessibility.
**Gate:** UI tests for RTL/LTR, light/dark, avatar states, draggable bounds, text growth, keyboard newline, typed+voice append, cancel/stop/send-now, queued state, progress alignment and responsive layouts.

### Phase 2 — Voice reliability
Fix Live token/session handshake based on measured failure evidence. Improve lifecycle, errors, token refresh, network reconnect, mic permission and Android WebView audio behavior. Add controlled background audio only after foreground reliability.
**Gate:** repeated connect/disconnect, 20-minute call, mic toggle, interruption, app background/foreground, Wi-Fi/mobile switch, permission denial/revocation, expired token and provider overload all yield deterministic behavior.

### Phase 3 — Durable request acceptance and event transport
Separate request acceptance from model/tool execution. Add task event journal and SSE or another supported streaming channel with reconnect/replay cursor; retain polling fallback. New unrelated messages get independent task IDs.
**Gate:** disconnect after acceptance and reconnect recovers exact request/progress with no duplicate task.

### Phase 4 — Deterministic agent engine
Audit and unify planner, capability router, dependency DAG, scheduler, checkpoints, step ledger, evidence and completion gate. Implement safe interruption/amendment/cancel/resume/retry.
**Gate:** compound task resumes from last verified step; no duplicate writes; all reported success has evidence.

### Phase 5 — Semantic rules and capability quality
Regression test explicit create intent, Xiaomi default, typo/catalog resolution, no catalog hallucination, protected actions and live permissions. Add capabilities only with server-side authorization and tests.
**Gate:** positive and negative tests cover every protected rule.

### Phase 6 — Learning memory
Implement scoped validated memory and retrieval. Add measured reuse for repeated workflows.
**Gate:** repeated request is faster with equivalent verified output; changed permission/catalog state overrides memory.

### Phase 7 — Provider resilience and performance
Benchmark existing Gemini against candidate providers on the real Arabic/English workload: p50/p95 latency, first-token time, tool-call correctness, availability, quotas, cost, data handling. Add adapter routing, circuit breaker, jittered retry and failover only for transient errors. Do not assume an always-warm server or permanent provider socket.
**Gate:** publish stage-level p50/p95 and success rate; immediate durable acknowledgement/progress is separated from provider completion time.

### Phase 8 — Native Android presence
Implement native draggable overlay bubble and explicit foreground voice service only if Android lifecycle, permissions, notifications and user consent are verified. Web/iOS get in-app equivalent. Do not ship overlay permission until a clear onboarding and stop control exist.
**Gate:** overlay can be hidden/revoked, no hidden microphone, no battery runaway, no cross-account leakage, and Android background restrictions are handled.

### Phase 9 — Diagnostics and production release
Ship redacted diagnostics, regression suite, database tests, Edge Function deployment, and exact signed Admin APK from merged main SHA.
**Gate:** test Arabic/English, themes, chat, dictation, voice call, compound reads/writes, PIN secure flow, interruption/resume, network reconnect, overlay (Android only), account switch, and diagnostic redaction.

## Current verified observations
- Main is `d049e1424c56ac6173ea8ebeec3b759bc11036b6`; chat Edge Function active v47 and voice Edge Function active v4.
- The current chat page already contains recording waveform state, stop/send-after-recording refs, and immediate transcription logic. Therefore the next UI pass should refactor and complete existing code rather than duplicate it.
- Current Live call uses client-side `@google/genai` Live WebSocket with a server-minted token. It maps `onerror` to a generic connectivity message and `onclose` to a generic session-ended message, discarding useful event details. This is a concrete diagnostics gap; token/session and transport cause still require inspection before claiming a root-cause fix.
- Current chat Edge Function is a direct Gemini `generateContent` call; it is not a persistent provider connection. An app-open readiness handshake can warm app auth/context, but cannot guarantee a warm Gemini connection or eliminate model latency.
- Production logs on 2026-12-01 show chat Edge Function requests around 4.5s in one recent sample, with progress-only calls around 150–250ms. These are individual samples, not a latency distribution.
- Android release workflow generates the Android project during CI and currently installs several Java plugins through workflow scripts; there is no checked-in native Android project. Native overlay/background audio therefore requires an explicit CI generation step and native source files, not only web code.

## First engineering slice
1. Finish audit of live token minting and the actual voice-call failure events.
2. Inspect exact Sarah header, page lifecycle, composer, local outbox, and task-progress render paths.
3. Add tests before refactoring.
4. Implement Phase 1 as a cohesive set of components and visual states.
5. Fix voice diagnostics/reliability in Phase 2 after evidence identifies token, provider, network, or WebView failure.
6. Do not implement an outside-app overlay or background microphone in the same change as the chat redesign; isolate native lifecycle and permissions as a separately testable phase.

## Release rules
- No broad DB permission weakening.
- No production business data changes as part of UI/agent refactoring.
- No deployment based only on compilation.
- No new provider/model selected without controlled benchmark and cost/limits review.
- No claim of always-on background listening or external overlay until native Android implementation is built and verified.
