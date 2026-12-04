# Sarah Native Live Audio Architecture

Status: implementation plan / draft. This document is the acceptance contract for replacing the current transcription-mediated voice call. It does not authorize production deployment.

## Product behavior

Sarah's live call is one continuous, bidirectional audio conversation:
- The client streams microphone audio to one native-audio Live model.
- The model returns audio and output transcription in the same session.
- The UI plays audio as it arrives and renders input/output text as it arrives.
- The user's utterance, assistant response, tool activity, and authoritative tool result are persisted in the existing Sarah conversation.
- The voice path must not call a second general-purpose LLM merely to re-interpret the transcript or synthesize the same answer.

Recorded voice messages remain a separate upload/transcription workflow. TTS providers remain a fallback for non-Live responses, not a mandatory hop in a healthy Live call.

## Current implementation findings

The current `SarahVoiceCall` is not a native voice conversation:
1. It opens Gemini Live with `responseModalities: [TEXT]` and `gemini-3.5-transcribe-live`.
2. It waits for `inputTranscription`, then calls `onSendTranscript`, which sends the transcript through the ordinary Sarah chat reasoning/tool pipeline.
3. It receives a completed text answer, then calls `sarahVoiceService.speak` to synthesize speech through a separate TTS provider.
4. The microphone callback stops forwarding audio while `processingRef.current` is true.

This serial chain explains both the extra latency and why the existing call is effectively speech-to-text + ordinary chat + text-to-speech. Fixing token minting alone cannot deliver the agreed product behavior.

## Target topology

```text
Phone / Sarah conversation UI
  |  microphone PCM 16 kHz (small streaming frames)
  |  WebSocket; one long-lived Live session
  v
Native-audio Live model (recommended model ID: gemini-3.8-live)
  |  audio response chunks (24 kHz PCM) + input/output transcript events
  |  function-call events only when an action is needed
  v
Sarah Live Tool Gateway (server-side, authenticated)
  |  reuse existing permission checks, account isolation, BIN challenge,
  |  idempotency, tool schemas, and DB transaction/RPC implementations
  v
Supabase database (source of truth)

In parallel, non-blocking conversation event persistence:
  user transcript / assistant transcript / tool-call status / verified result
  -> existing Sarah conversation archive and audit trail
```

The Live model is the conversational brain for the voice session. Do not send every utterance to the regular chat LLM. For a request requiring a business operation, Live emits a typed function call. The server gateway validates identity, role, permission, arguments, confirmation/BIN requirements, and idempotency, then invokes the existing authoritative operation. The gateway returns a structured result to the same Live session. No model-generated claim is treated as proof of success.

## Security and financial invariants

- The browser never receives provider API keys or service-role credentials. The browser may hold only a short-lived, single-use, constrained ephemeral Live token.
- The gateway derives the actor and account from the authenticated session; never trust user/account IDs supplied by model arguments.
- Reuse existing DB-level authorization and tool implementations. Do not duplicate financial business logic in the Live gateway.
- Apply idempotency keys to mutating tool calls; retries and reconnects must not create duplicate orders, payments, deliveries, or adjustments.
- BIN/PIN is entered only in the existing secure UI challenge flow. It must never be sent to Gemini, written into chat messages, or included in logs.
- Persist tool intent/status separately from verified outcome. Mark success only after the database transaction/RPC confirms it.
- A model transcript or spoken confirmation is not an authoritative financial record.
- Keep per-account conversation isolation and permission-epoch invalidation.

## Latency and streaming rules

- Prewarm the constrained token and provider configuration when the conversation page opens; request microphone permission only after the user explicitly starts Live.
- Reuse one WebSocket session across turns. Do not mint a token or recreate the model session per utterance.
- Stream audio frames continuously at the documented input format (16 kHz, mono, 16-bit PCM); do not wait for a complete recording or transcript.
- Request `AUDIO` output and enable both `input_audio_transcription` and `output_audio_transcription`. Conversational Live models reject `TEXT` as the response modality.
- Play output PCM as it arrives; do not wait for the entire answer or call an external TTS provider on the normal path.
- Render partial/final input and output transcripts independently of audio playback.
- Keep the microphone stream active while the model is speaking and support barge-in/interruption; do not globally block input while a tool or response is in progress.
- Persist conversation events asynchronously with bounded queues and retry. Persistence failure must be visible and recoverable; it must not silently claim a durable save.
- Record stage timings (page prewarm, token mint, WebSocket setup, first input frame, first transcript, first output audio, tool round-trip, persistence ack) without recording secrets or raw sensitive audio.

## Failure behavior

- Live unavailable: explain the exact category and offer an explicit fallback to recorded voice/text; do not silently downgrade a Live request to text-only.
- Live socket dropped: use session-resumption checkpoints when available; otherwise reconnect with a bounded policy and show whether the previous turn was persisted.
- Tool rejected/permission denied/BIN required: return a structured status to Live and the UI; do not speak success.
- Tool outcome uncertain after a timeout: query by idempotency key / operation ID before retrying.
- Archive write fails: keep a local pending event queue and visibly mark it as pending; reconcile when online. Never show a persisted marker until the server confirms it.

## Rollout stages and acceptance gates

1. **Contract and inventory:** map the existing tool execution, BIN challenge, chat archive, and audit paths; add tests for all invariants.
2. **Native Live transport:** switch constrained token + client setup to `gemini-3.8-live`, `AUDIO`, input/output transcription, streaming PCM playback, and barge-in. No production rollout yet.
3. **Tool gateway:** bridge Live function calls to existing server-side tools without invoking the general chat LLM for every utterance. Verify permissions, account isolation, BIN, idempotency, and DB transaction results.
4. **Conversation event stream:** persist transcripts and tool lifecycle events in the existing archive, asynchronously, with replay/reconciliation.
5. **Regression and performance:** test on Android 12 / Samsung Note 10+, unstable network, interruption, account switching, expired token, quota, and concurrent tool calls. Measure p50/p95 first-audio and tool timings.
6. **Controlled rollout:** merge only after CI and code review; production migration/Edge deployment requires explicit authorization. No Vercel deployment is part of this workflow.

## Definition of done

A live call is accepted only when all are true:
- User speech is streamed directly to the native-audio model.
- Sarah's first response is audible without waiting for a separate chat-model + TTS chain.
- User and assistant text appear alongside the audio in the same conversation.
- Mutating tool calls execute only through authenticated server-side checks and existing DB operations.
- The conversation shows live progress and only database-confirmed results as completed.
- Conversation history survives closing/reopening the page and reconnecting.
- No duplicate financial operation occurs under retry, interruption, or reconnect.
- Automated security, integration, and timing contract tests pass.
