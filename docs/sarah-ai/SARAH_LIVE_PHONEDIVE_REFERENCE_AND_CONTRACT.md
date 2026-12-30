# Sarah Live — PhoneDive-style interaction reference and implementation contract

Date: 2026-12-30

## Reference inspection

The public PhoneDive project (tamtom/phonedive) was inspected as a behavioral and architecture reference, not as code to copy. Its Android implementation separates:
- an AccessibilityService session owner and executor;
- screen observations built from the Accessibility tree, stable target identity and optional screenshots;
- a movable overlay/orb with visible listening/thinking/acting/waiting/done states, pause/stop and confirmation controls;
- a live voice/vision session and audio service lifecycle;
- a command planner that waits for the screen to settle and verifies the next observation after each action.

The PhoneDive README describes live voice + screen, screen-settle waits, instant local commands (stop/wait/continue), cross-app actions and a user-visible floating orb. The Android sources use an AccessibilityService, Accessibility overlay windows and a foreground service for microphone / MediaProjection sessions.

## Product contract for ChargerPointNew

Sarah Live is a second execution mode inside the existing Sarah product, not a replacement for Sarah's current permissioned business assistant.

### Existing Sarah (preserved)
- Existing chat, live voice, provider configuration, business capabilities, authorization and BIN flows remain unchanged.
- Existing business mutations remain on the canonical application Use Case, local-first outbox and sync engine path.
- Existing USSD AccessibilityService remains narrowly scoped to telephony/payment-helper packages.

### Sarah Live — APP_ONLY
- Operates only while ChargerPointNew is the foreground package.
- Uses the same on-device screen interaction surface as a person: observe accessible UI, identify a unique target, tap/type/scroll/back, wait for a stable next screen, and verify the expected change.
- It does not call the current Sarah business tool router as a substitute for screen interaction.
- No action may target another package. The native service enforces the package restriction, not only the model prompt.
- APP_ONLY still requires the user to enable Sarah Live's Accessibility service because it is genuine UI automation, not silent backend execution.

### Sarah Live — DEVICE_WIDE
- Uses the same session and executor but removes the package restriction only after the user explicitly selects this scope and starts a session.
- Requires explicit Accessibility enablement. Screen vision requires a separate MediaProjection system consent session.
- Cross-app actions, external communications, deletions, purchases and payments require a clear preview and user confirmation.
- Screen lock, secure windows, permission revocation, stale target or unexpected dialog pauses the run.

## UI and interaction behavior

- Settings entry: Sarah Live, separate from existing Sarah permission settings.
- Scope selector: "داخل نقطة الشحن فقط" / "الهاتف بالكامل".
- Setup checklist reports Accessibility and (when needed) screen capture state.
- Floating movable Sarah orb appears only during an explicitly started session; it shows listening/thinking/acting/paused states and provides stop.
- User can drag the orb; position is stored locally.
- Live speech remains user-started and visible; no covert always-on microphone.
- Instant local controls (stop, pause, continue, cancel) are handled locally and never wait for an LLM round-trip.

## Execution loop

1. Receive typed or spoken request.
2. Capture current package, accessible window tree, screen dimensions, keyboard/dialog state and optional consented screenshot.
3. Build a bounded observation; sensitive text fields are redacted and PIN/BIN/OTP/password values are never sent to a model.
4. Planner proposes one typed action with target identity and expected postcondition.
5. Policy gate verifies scope, current package, permission/session state and risk.
6. Executor revalidates target against a fresh observation, then performs exactly one action.
7. Wait for UI/window stability, observe again and verify the postcondition.
8. Continue, ask a concise clarification, request confirmation or stop. A dispatched tap is not proof of success.

## Capacitor / Android build integration

ChargerPointNew is a Capacitor app whose GitHub Actions workflow generates the Android project on each build. Native Sarah Live sources, service XML, strings, manifest declarations and plugin registration must therefore be installed by the workflow after `npx cap add android` and before Gradle build. Committing generated `android/` output alone is not durable.

## Delivery sequence

1. Native permission/session bridge and app-only package enforcement.
2. In-app settings and explicit scope selection.
3. Movable accessibility overlay with pause/stop and state feedback.
4. Bounded screen observation and verified tap/type/scroll/back actions.
5. Reuse existing Sarah Live voice transport as the voice front-end, while routing live control turns to the new executor rather than business tools.
6. Consent-based screenshot vision and multimodal streaming.
7. Device-wide mode and device testing.

No production deploy or merge until CI and Samsung Note 10+ Android 12 manual tests pass.
