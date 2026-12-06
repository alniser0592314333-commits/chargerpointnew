import { describe, expect, it } from 'vitest';
import { isBinRequiredOutboxCommand, redactAuthorizationSecretsFromPayload } from '../infrastructure/sync/binAuthorization';

describe('queued BIN authorization classification', () => {
  it('holds offline customer payments until a BIN is supplied', () => {
    expect(isBinRequiredOutboxCommand({
      commandType: 'CREATE_PAYMENT',
      payload: { deferBinVerification: true },
    })).toBe(true);
  });

  it('recovers legacy payment commands rejected by the server for a missing BIN', () => {
    expect(isBinRequiredOutboxCommand({
      commandType: 'CREATE_PAYMENT',
      payload: {},
      lastError: 'Authorization required: BIN is required for CREATE_PAYMENT',
    })).toBe(true);
  });

  it('does not ask for a new BIN after a command already has one and is no longer deferred', () => {
    expect(isBinRequiredOutboxCommand({
      commandType: 'CREATE_PAYMENT',
      payload: { bin: '1234', deferBinVerification: false },
    })).toBe(false);
  });

  it('does not affect ordinary non-financial commands', () => {
    expect(isBinRequiredOutboxCommand({
      commandType: 'CREATE_ORDER',
      payload: { deferBinVerification: true },
    })).toBe(false);
  });
});


describe('legacy payment BIN enforcement and credential redaction', () => {
  it('blocks a legacy CREATE_PAYMENT with no BIN even without a deferred flag or server error', () => {
    expect(isBinRequiredOutboxCommand({ commandType: 'CREATE_PAYMENT', payload: {} })).toBe(true);
  });

  it('redacts every supported BIN alias and local-only approval marker', () => {
    expect(redactAuthorizationSecretsFromPayload({
      customerId: 'customer-1', amountMinor: 500, bin: '1234', adminBin: '1234',
      admin_bin: '1234', BIN: '1234', ADMIN_BIN: '1234', AdminBin: '1234',
      deferBinVerification: true, offlinePendingApproval: true,
    })).toEqual({ customerId: 'customer-1', amountMinor: 500 });
  });
});
