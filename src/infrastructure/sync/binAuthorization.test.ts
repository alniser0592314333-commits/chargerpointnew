import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearTransientBinCredential,
  getTransientBinCredential,
  isBinRequiredOutboxCommand,
  setTransientBinCredential,
  redactBinCredentialFromPayload,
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
    expect(isBinRequiredOutboxCommand(item)).toBe(true);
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
