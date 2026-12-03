# Sarah multi-provider failover design

## Goals

- Keep one ordered provider chain per capability: speech-to-text, reasoning, and text-to-speech.
- Move to the next configured provider immediately on quota exhaustion, transient upstream failures, or transport timeouts.
- Never send credentials to the browser or to model prompts.
- Keep authorization, capability selection, validation, financial invariants, secure BIN confirmation, task checkpoints, and idempotency in the existing Sarah server/database layer.
- Preserve the original uploaded audio so a speech provider switch never asks the user to record again.

## Latency policy

- Do not health-check providers serially before a real request.
- Do not add a fixed sleep before failover.
- Use a per-provider timeout bounded by the remaining Edge Function request budget.
- Open a short in-memory circuit after repeated transient failures; skip an open provider on subsequent requests.
- Treat quota exhaustion as an immediate failover signal.
- Do not fail over on malformed input or other non-retryable 4xx responses.

## Financial safety boundary

A provider is only an interpreter/generator. It cannot execute SQL or authorize an action. Sarah's existing server-side capability registry and database RPCs remain authoritative. A provider switch must reuse the same durable task/request ID and verified step ledger. A successful mutation is never replayed because a later model response or speech synthesis failed.

## Rollout order

1. Add and test the shared failover policy.
2. Add independent STT and TTS provider adapters and secure server-side credentials.
3. Add a provider-neutral LLM adapter for OpenAI-compatible tool calling, then test function-call and function-result round trips before enabling it.
4. Add secure admin configuration for provider order and per-provider keys.
5. Run contract, unit, integration, and production-safe smoke tests before enabling any fallback.
6. Enable providers gradually; do not deploy provider keys or change production configuration until credentials are explicitly configured.

## Initial provider candidates

- STT: Groq Whisper, then Deepgram; optional Cloudflare Whisper after account-scoped credentials are configured.
- LLM: Gemini primary, Groq OpenAI-compatible chat as first fallback; OpenAI as a separately configured fallback. Anthropic requires its own message/tool adapter and is not treated as wire-compatible.
- TTS: ElevenLabs primary, then a tested Arabic-capable fallback. A TTS failure must not turn a successful text answer or financial action into a failed task.
