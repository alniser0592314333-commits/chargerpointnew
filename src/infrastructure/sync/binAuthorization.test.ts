import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearTransientBinCredential,
  getTransientBinCredential,
  isBinRequiredOutboxCommand,
  isPaymentProofRequiredOutboxCommand,
  isPaymentOutboxCommandType,
  hasVerifiedPaymentRetryAuthorization,
  setTransientBinCredential,
  redactBinCredentialFromPayload,
  redactAuthorizationSecretsFromPayload,
} from './binAuthorization';

afterEach(() => {
  vi.useRealTimers();
});

describe('transient BIN authorization', () => {
  it('keeps a BIN available only in memory for the matching command and account', () => {
    const item = {
      commandId: 'payment-command',
      actorAdminId: 'admin-a',
      commandType: 'CREATE_PAYMENT',
      payload: { requiresBinAuthorization: true },
    };
    setTransientBinCredential(item.commandId, item.actorAdminId, '1234');
    expect(getTransientBinCredential(item.commandId, item.actorAdminId)).toBe('1234');
    expect(isBinRequiredOutboxCommand(item)).toBe(false);
    expect(getTransientBinCredential(item.commandId, 'admin-b')).toBeNull();
    expect(getTransientBinCredential(item.commandId, 'admin-a')).toBe('1234');
    expect(isBinRequiredOutboxCommand(item)).toBe(false);
    clearTransientBinCredential(item.commandId, item.actorAdminId);
    expect(isBinRequiredOutboxCommand(item)).toBe(true);
  });

  it('rejects malformed credentials and expires them automatically', () => {
    expect(() => setTransientBinCredential('command', 'admin-a', '12x4')).toThrow('INVALID_TRANSIENT_BIN_CREDENTIAL');
    vi.useFakeTimers();
    setTransientBinCredential('command', 'admin-a', '9876');
    vi.advanceTimersByTime(2 * 60 * 1000 + 1);
    expect(getTransientBinCredential('command', 'admin-a')).toBeNull();
  });

  it('does not accept a persisted BIN marker as a substitute for a fresh credential', () => {
    expect(isBinRequiredOutboxCommand({
      commandId: 'deliver-command',
      actorAdminId: 'admin-a',
      commandType: 'DELIVER_ORDER_ITEM',
      payload: { requiresBinAuthorization: true },
    })).toBe(true);
  });

  it('preserves a server-rejected conflict after its one-time BIN credential is consumed', () => {
    const item = {
      commandId: 'deliver-conflict',
      actorAdminId: 'admin-a',
      commandType: 'DELIVER_ORDER_ITEM',
      status: 'conflict',
      lastError: 'CONFLICT: VERSION_CONFLICT [409]',
      payload: { requiresBinAuthorization: true },
    };
    setTransientBinCredential(item.commandId, item.actorAdminId, '1234');
    expect(isBinRequiredOutboxCommand(item)).toBe(false);
    clearTransientBinCredential(item.commandId, item.actorAdminId);
    expect(isBinRequiredOutboxCommand(item)).toBe(false);
    expect(item.status).toBe('conflict');

    // IDEMPOTENCY_CONFLICT is stored as rejected by the engine for legacy
    // compatibility, but history still classifies it as a server conflict.
    expect(isBinRequiredOutboxCommand({
      commandId: 'idempotency-conflict',
      actorAdminId: 'admin-a',
      commandType: 'DELIVER_ORDER_ITEM',
      status: 'rejected',
      lastError: 'CONFLICT: IDEMPOTENCY_CONFLICT [409]',
      payload: { requiresBinAuthorization: true },
    })).toBe(false);
  });
});


describe('persisted BIN redaction', () => {
  it('removes the credential but preserves a non-secret reauthorization marker', () => {
    expect(redactBinCredentialFromPayload({
      bin: '1234',
      deferBinVerification: false,
      paymentId: 'payment-1',
    })).toEqual({
      paymentId: 'payment-1',
      requiresBinAuthorization: true,
    });
  });

  it('does not invent a BIN requirement for ordinary commands', () => {
    expect(redactBinCredentialFromPayload({ note: 'ordinary' })).toEqual({ note: 'ordinary' });
  });
});


describe('legacy credential safety', () => {
  it('does not automatically trust a BIN already stored in an old Outbox record', () => {
    expect(isBinRequiredOutboxCommand({
      commandId: 'legacy-delivery',
      actorAdminId: 'admin-a',
      commandType: 'DELIVER_ORDER_ITEM',
      payload: { bin: '1234' },
    })).toBe(true);
  });

  it('removes both credential and local-only authorization markers after acceptance', () => {
    expect(redactAuthorizationSecretsFromPayload({
      bin: '1234',
      requiresBinAuthorization: true,
      deferBinVerification: false,
      orderId: 'order-1',
    })).toEqual({ orderId: 'order-1' });
  });
});


describe('payment BIN retry gate', () => {
  it('does not expose a rejected payment for direct BIN retry before server absence proof', () => {
    expect(isBinRequiredOutboxCommand({
      commandId: 'payment-1',
      actorAdminId: 'admin-a',
      commandType: 'CREATE_PAYMENT',
      status: 'rejected',
      lastError: 'NETWORK: Load failed',
      payload: { requiresBinAuthorization: true },
    })).toBe(false);
  });

  it('allows BIN only after the server proves both payment and processed command are absent', () => {
    expect(isBinRequiredOutboxCommand({
      commandId: 'payment-1',
      actorAdminId: 'admin-a',
      commandType: 'CREATE_PAYMENT',
      status: 'rejected',
      lastError: 'PAYMENT_ABSENCE_VERIFIED: NETWORK: Load failed',
      payload: { requiresBinAuthorization: true },
    })).toBe(true);
  });

  it('keeps a payment blocked when the server proof itself was unavailable or inconclusive', () => {
    expect(isBinRequiredOutboxCommand({
      commandId: 'payment-1',
      actorAdminId: 'admin-a',
      commandType: 'CREATE_PAYMENT',
      status: 'rejected',
      lastError: 'PAYMENT_PROOF_REQUIRED: SERVER_VERIFICATION_FAILED: HTTP 404',
      payload: { requiresBinAuthorization: true },
    })).toBe(false);
  });
});


describe('payment proof barrier', () => {
  it('recognizes POST_PAYMENT as a legacy payment command and keeps it proof-gated', () => {
    const item = {
      commandId: 'legacy-post-payment',
      actorAdminId: 'admin-a',
      commandType: 'POST_PAYMENT',
      status: 'rejected',
      retryCount: 1,
      lastError: 'PAYMENT_PROOF_REQUIRED: inconclusive',
      payload: { requiresBinAuthorization: true },
    };
    expect(isPaymentOutboxCommandType(item.commandType)).toBe(true);
    expect(isPaymentProofRequiredOutboxCommand(item)).toBe(true);
    expect(isBinRequiredOutboxCommand(item)).toBe(false);
    item.lastError = 'PAYMENT_ABSENCE_VERIFIED: BIN_REQUIRED';
    expect(isBinRequiredOutboxCommand(item)).toBe(true);
    setTransientBinCredential(item.commandId, item.actorAdminId, '1234');
    expect(isBinRequiredOutboxCommand(item)).toBe(false);
    clearTransientBinCredential(item.commandId, item.actorAdminId);
  });

  it('requires proof for rejected and previously attempted payments even without a marker', () => {
    const rejected = {
      commandId: 'payment-rejected',
      actorAdminId: 'admin-a',
      commandType: 'CREATE_PAYMENT',
      status: 'rejected',
      retryCount: 1,
      payload: { requiresBinAuthorization: true },
    };
    const interrupted = {
      commandId: 'payment-interrupted',
      actorAdminId: 'admin-a',
      commandType: 'CREATE_PAYMENT',
      status: 'pending',
      retryCount: 1,
      payload: { requiresBinAuthorization: true },
    };
    expect(isPaymentProofRequiredOutboxCommand(rejected)).toBe(true);
    expect(isPaymentProofRequiredOutboxCommand(interrupted, 1)).toBe(true);
  });

  it('allows a genuinely new payment only when attempt history explicitly says zero', () => {
    const fresh = {
      commandId: 'payment-fresh',
      actorAdminId: 'admin-a',
      commandType: 'CREATE_PAYMENT',
      status: 'pending',
      retryCount: 0,
      payload: { requiresBinAuthorization: true },
    };
    expect(isPaymentProofRequiredOutboxCommand(fresh, 0)).toBe(false);
    expect(isPaymentProofRequiredOutboxCommand(fresh, null)).toBe(true);
    expect(isPaymentProofRequiredOutboxCommand(fresh)).toBe(true);
  });

  it('does not let a stale transient BIN bypass an uncertain payment proof barrier', () => {
    const interrupted = {
      commandId: 'payment-interrupted-bin',
      actorAdminId: 'admin-a',
      commandType: 'CREATE_PAYMENT',
      status: 'pending',
      retryCount: 1,
      payload: { requiresBinAuthorization: true },
    };
    setTransientBinCredential(interrupted.commandId, interrupted.actorAdminId, '1234');
    expect(isBinRequiredOutboxCommand(interrupted)).toBe(false);
    expect(isPaymentProofRequiredOutboxCommand(interrupted, 1)).toBe(true);
    clearTransientBinCredential(interrupted.commandId, interrupted.actorAdminId);
  });

  it('blocks sending while server proof is required without exposing a BIN prompt', () => {
    const item = {
      commandId: 'payment-1',
      actorAdminId: 'admin-a',
      commandType: 'CREATE_PAYMENT',
      status: 'pending',
      lastError: 'PAYMENT_PROOF_REQUIRED: SERVER_VERIFICATION_FAILED: HTTP 404',
      payload: { requiresBinAuthorization: true },
    };
    expect(isPaymentProofRequiredOutboxCommand(item)).toBe(true);
    expect(isBinRequiredOutboxCommand(item)).toBe(false);
  });

  it('requires both an absence-proof marker and a fresh BIN for retry authorization', () => {
    const item = {
      commandId: 'payment-authorized-retry',
      actorAdminId: 'admin-a',
      commandType: 'CREATE_PAYMENT',
      status: 'rejected',
      lastError: 'PAYMENT_ABSENCE_VERIFIED: BIN_REQUIRED',
      payload: { requiresBinAuthorization: true },
    };
    expect(hasVerifiedPaymentRetryAuthorization(item)).toBe(false);
    setTransientBinCredential(item.commandId, item.actorAdminId, '1234');
    expect(hasVerifiedPaymentRetryAuthorization(item)).toBe(true);
    clearTransientBinCredential(item.commandId, item.actorAdminId);
    expect(hasVerifiedPaymentRetryAuthorization(item)).toBe(false);
  });

  it('allows sending only after absence proof and a fresh transient BIN', () => {
    const item = {
      commandId: 'payment-1',
      actorAdminId: 'admin-a',
      commandType: 'CREATE_PAYMENT',
      status: 'pending',
      lastError: 'PAYMENT_ABSENCE_VERIFIED: NETWORK: Load failed',
      payload: { requiresBinAuthorization: true },
    };
    expect(isPaymentProofRequiredOutboxCommand(item)).toBe(false);
    expect(isBinRequiredOutboxCommand(item)).toBe(true);
    setTransientBinCredential(item.commandId, item.actorAdminId, '1234');
    expect(isBinRequiredOutboxCommand(item)).toBe(false);
    clearTransientBinCredential(item.commandId, item.actorAdminId);
  });
});
