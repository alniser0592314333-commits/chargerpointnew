# Sarah Phone Agent Integration Design

**Target repository:** ChargerPointNew  
**Implementation branch:** `feat/sarah-phone-agent-foundation`  
**Status:** Architecture foundation; implementation must proceed behind feature flags and must not deploy to production before validation.

## 1. Product decision

Sarah remains the assistant inside ChargerPointNew. The PhoneDive-style experience is added to the existing Sarah identity, conversation history, voice experience, task engine, permission model, diagnostics and provider configuration. This is not a second assistant and does not replace the current business agent.

The user selects one of two explicit execution scopes:

- `APP_ONLY`: actions are restricted to ChargerPointNew. The assistant uses app-owned semantic capabilities and existing application/use-case boundaries. It must not invoke Android-wide UI automation.
- `DEVICE_WIDE`: the assistant may interact with other Android apps and system UI only after the user separately enables the required Android permissions and starts an explicit control session. This scope includes app capabilities plus approved native device capabilities.

The selected scope is part of the task envelope and is revalidated at execution time. A task cannot silently widen its scope. Switching accounts, permission epoch, or revoking a device permission invalidates pending execution.

## 2. Existing platform baseline

ChargerPointNew is a React + TypeScript + Vite application packaged with Capacitor 7 for Android. Sarah already has chat, voice, Supabase-backed task execution, capability routing, progress/checkpoints, account-scoped conversation state, diagnostics and protected BIN flows.

The repository also contains an existing narrowly scoped Android AccessibilityService for USSD/payment-helper workflows. It is not a general device controller and must remain isolated; do not broaden its package filters or repurpose its encrypted pending-step channel as a general automation interface.

## 3. Target architecture

### Shared agent layer

- Conversation and voice: preserve existing Sarah chat and live voice paths.
- Planner: translate user intent into a typed plan with a declared execution scope.
- Policy gate: validate actor, account, session, permission epoch, scope, target app, and action risk.
- Capability router: route each step to an app capability or native device capability.
- Scheduler: bounded execution, dependencies, cancellation, deadlines and checkpoints.
- Evidence verifier: confirm postconditions from app state, Accessibility state, or explicit system result before reporting success.
- Diagnostics: record correlation IDs, timings and sanitized error codes only.

### App-only adapter

- Use explicit app-owned semantic actions, route/navigation APIs, and existing service/use-case methods.
- Business mutations must continue through canonical application use cases, local-first command/outbox/sync paths and authoritative Supabase RPC enforcement.
- Never automate the app's own visible UI through global Accessibility when a direct, typed app capability exists.
- Add a registry that exposes only supported, typed operations and safe read models. The LLM cannot invoke arbitrary JavaScript, arbitrary URLs, or raw database writes.
- Keep existing role permissions, BIN confirmation and idempotency requirements unchanged.

### Android device adapter

Implement a separate Capacitor native plugin/module with a narrow command contract. It may expose:
- current foreground package and sanitized window/element summaries;
- semantic node lookup by resource ID, text, content description and bounds;
- tap, long-press, scroll, back, home and text entry where Android permits;
- screenshot capture through a user-consented MediaProjection session;
- launch app / open supported system settings intents;
- state observation and post-action verification.

The device adapter must not expose arbitrary shell execution, arbitrary intent injection, hidden API access, credential scraping, or unrestricted filesystem access.

## 4. Android permission and lifecycle model

- AccessibilityService: dedicated service with clear user-facing disclosure, explicit enablement in Android Settings, minimal event subscriptions and target/action policy. It must not be enabled or silently activated by the app.
- MediaProjection: request Android's system consent for each capture session as required by the OS; show clear active-capture state and stop promptly when revoked or session ends.
- Overlay: optional and separate from device control. Request `SYSTEM_ALERT_WINDOW` only if the user enables an outside-app floating orb. In-app Sarah dock does not need overlay permission.
- Foreground service: only for user-started, visible ongoing operations that qualify under current Android rules; persistent notification and explicit stop action.
- Microphone: no covert or always-on capture. Voice starts only from a clear user action with visible state. Stop on user request, permission revocation, service loss or lifecycle failure.
- Sensitive surfaces: do not promise access to secure windows, protected content, biometric prompts, lock screen secrets, or apps that block Accessibility/screen capture.
- Google Play: evaluate Accessibility API declaration, disclosure, consent and policy eligibility before distribution. Sideload/test builds do not remove Android security restrictions.

## 5. Scope and risk policy

Every command includes:
- `task_id`, `step_id`, `correlation_id`;
- `execution_scope` (`APP_ONLY` or `DEVICE_WIDE`);
- authenticated actor/account/session identity and permission epoch;
- target package/app capability;
- typed action and arguments;
- risk class and expected postcondition;
- deadline and idempotency key where applicable.

Risk classes:
- Read/navigation: may execute within granted scope.
- Reversible UI edits: require clear target and verification.
- External communication, submission, deletion, purchase, payment, account/security changes: require a preview and explicit confirmation immediately before execution.
- Authentication secrets, PIN/BIN, OTP and passwords: never pass to the model or diagnostics; do not read or replay secrets from other apps.

An ambiguous target, stale screen, unexpected dialog, unknown execution result, or scope mismatch must stop the affected step and ask or reconcile. Never infer success from a tap being dispatched.

## 6. Rollout plan

### Stage 0 — Baseline and branch safety
- Preserve current main and existing open PRs; do not merge unrelated changes.
- Inventory Android build packaging, manifest injection, Capacitor plugin registration and current accessibility implementation.
- Map Sarah chat, voice, capability routing, task checkpoint and diagnostics boundaries.
- No production Supabase migration, Edge Function deployment or Vercel deployment.

### Stage 1 — Scope foundation (APP_ONLY)
- Add typed execution-scope model and persisted user preference.
- Add a scope-aware router that defaults to `APP_ONLY`.
- Add contract tests proving device-wide actions cannot run in app-only mode.
- Preserve all existing Sarah operations and authorization checks.

### Stage 2 — Native device-control foundation
- Add a separate native plugin contract and Android implementation behind a disabled feature flag.
- Implement permission status/consent flows, foreground session lifecycle, safe screen/element summaries and stop control.
- Keep the existing USSD service isolated.
- Add Android instrumentation/manual test plan for Samsung Note 10+ Android 12.

### Stage 3 — Verified device actions
- Add bounded tap/scroll/back/home/text actions, state waits and postcondition verification.
- Add safe allowlists, target package restrictions, stale-screen detection and action audit events.
- No sensitive external writes without confirmation.

### Stage 4 — Vision and voice orchestration
- Add consent-based screenshots and visual grounding for elements not represented by accessibility nodes.
- Connect spoken requests to the same task planner and action router.
- Add interruption, cancellation, reconnect and recovery behavior.

### Stage 5 — Quality and release
- Test app-only regression suite, device-wide permission denial/revocation, Android lifecycle, app switching, screen lock, secure windows, network loss, and partial failures.
- Verify all business actions still use canonical business capabilities and financial postconditions.
- Build APK through GitHub Actions and test on device. Production deployment remains separate and requires explicit release approval.

## 7. Required acceptance tests

1. APP_ONLY mode cannot launch or manipulate another app through the device adapter.
2. DEVICE_WIDE mode remains unavailable until the user grants the exact required Android permission.
3. Revoking Accessibility or MediaProjection stops further actions and clears active session state.
4. A tap dispatch without a verified postcondition is not reported as success.
5. An unexpected dialog or changed target pauses execution.
6. Sensitive actions show a preview and require explicit confirmation.
7. PIN/BIN/OTP/password values never appear in prompts, transcripts, logs, diagnostics or checkpoints.
8. Account switch or permission-epoch change invalidates stale tasks.
9. Existing Sarah business operations retain canonical use-case, idempotency, BIN and database authorization boundaries.
10. Existing USSD automation remains limited to its current payment/telephony targets.
11. No feature is enabled for production users until CI and device tests pass.

## 8. Non-goals

- Replacing the ChargerPointNew UI or business domain with a generic phone automation app.
- Root access, shell access, bypassing Android permission dialogs, or controlling secure system surfaces.
- Silent background microphone or screen capture.
- Allowing the language model to execute arbitrary code or issue untyped native commands.
