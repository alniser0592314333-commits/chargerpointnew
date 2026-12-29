import { describe, expect, it } from 'vitest';
import { OutboxRecord, SyncHistoryRecord } from '../localDb/localDb';
import { VerifyProcessedPaymentRecoveryResult } from '../../services/supabase/client';
import { assessCustomerCreateRecovery, getOldestFirstSafeRetryCommands, isCanonicalPaymentLedgerRow, isIsoBusinessDate, isMissingBusinessDayRecoveryItem, isPaymentReconciliationCandidate, normalizeCustomerPhoneForRecovery, verifyAppliedPaymentEvidence } from './syncRecovery';
import { classifySyncError, isRetryableOutboxError, isSafeTransportRetryError } from './syncEngine';
import { isMissingDayCommand } from './dayRepairService';

const command = {
  commandId: 'payment-command',
  commandType: 'CREATE_PAYMENT',
  aggregateType: 'payments',
  aggregateId: 'payment-row-id',
  payload: {
    id: 'payment-row-id',
    commandId: 'payment-command',
    customerId: 'customer-1',
    amountMinor: 1300,
    paymentMethod: 'CASH',
    reference: 'cash received',
  },
  actorAdminId: 'admin-1',
  status: 'rejected',
  lastError: 'IDEMPOTENCY_CONFLICT: already executed with different payload',
  createdAt: '2026-12-01T13:47:32.000Z',
} as OutboxRecord;

const proof = {
  verified: true,
  commandId: 'payment-command',
  paymentId: 'payment-row-id',
  customerId: 'customer-1',
  amountMinor: 1300,
  paymentMethod: 'CASH',
  reference: 'cash received',
  processedAt: '2026-12-01T13:47:48.000Z',
  paymentCreatedAt: '2026-12-01T13:47:47.000Z',
  ledgerEntryCount: 1,
  ledgerTotalMinor: 1300,
} as VerifyProcessedPaymentRecoveryResult;

describe('missing business-day discovery across dependency chains', () => {
  const dayId = '2926373f-ceae-45e2-8e62-d6fdd05b5f99';
  const earlierOrderCommand = {
    commandId: 'earlier-order-command',
    commandType: 'CREATE_ORDER',
    aggregateType: 'orders',
    aggregateId: 'earlier-order',
    payload: { id: 'earlier-order' },
    actorAdminId: 'admin-1',
    status: 'blocked',
    createdAt: '2026-12-19T09:10:11.000Z',
  } as OutboxRecord;

  it('discovers a blocked order whose dependency chain names the unresolved OPEN_DAY', () => {
    const blockedOrder = {
      commandId: 'blocked-order-command',
      commandType: 'CREATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'order-1',
      payload: { id: 'order-1', dayId },
      actorAdminId: 'admin-1',
      status: 'blocked',
      dependencyCommandId: earlierOrderCommand.commandId,
      lastError: `Waiting for dependencies: ${earlierOrderCommand.commandId}, ${dayId}`,
      createdAt: '2026-12-19T09:10:12.000Z',
    } as OutboxRecord;
    const outboxById = new Map([
      [earlierOrderCommand.commandId, earlierOrderCommand],
    ]);

    expect(isMissingDayCommand(blockedOrder, undefined, outboxById, [], [])).toBe(true);
  });

  it('does not classify an unrelated blocked order as a missing-day repair', () => {
    const blockedOrder = {
      commandId: 'blocked-order-command',
      commandType: 'CREATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'order-1',
      payload: { id: 'order-1', dayId },
      actorAdminId: 'admin-1',
      status: 'blocked',
      dependencyCommandId: earlierOrderCommand.commandId,
      lastError: `Waiting for dependencies: ${earlierOrderCommand.commandId}`,
      createdAt: '2026-12-19T09:10:12.000Z',
    } as OutboxRecord;

    expect(isMissingDayCommand(
      blockedOrder,
      undefined,
      new Map([[earlierOrderCommand.commandId, earlierOrderCommand]]),
      [],
      [],
    )).toBe(false);
  });
});

describe('shared missing business-day recovery classification', () => {
  const dayId = '2926373f-ceae-45e2-8e62-d6fdd05b5f99';

  it('recognizes a blocked CREATE_ORDER whose dependency error includes its day ID', () => {
    const command = {
      commandId: 'blocked-order',
      commandType: 'CREATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'order-1',
      payload: { id: 'order-1', dayId },
      actorAdminId: 'admin-1',
      status: 'blocked',
      lastError: `Waiting for dependencies: prior-order, ${dayId}`,
      createdAt: '2026-12-19T09:10:12.000Z',
    } as OutboxRecord;

    expect(isMissingBusinessDayRecoveryItem(command)).toBe(true);
  });

  it('uses history evidence and excludes accepted or unrelated blocked commands', () => {
    const command = {
      commandId: 'blocked-order',
      commandType: 'CREATE_ORDER',
      aggregateType: 'orders',
      aggregateId: 'order-1',
      payload: { id: 'order-1', dayId },
      actorAdminId: 'admin-1',
      status: 'blocked',
      lastError: undefined,
      createdAt: '2026-12-19T09:10:12.000Z',
    } as OutboxRecord;

    expect(isMissingBusinessDayRecoveryItem({
      ...command,
      lastError: 'Waiting for dependencies: prior-command',
    } as OutboxRecord, {
      errorMessage: 'Business day not found',
      errorClass: 'MISSING_BUSINESS_DAY',
    } as SyncHistoryRecord)).toBe(true);
    expect(isMissingBusinessDayRecoveryItem({
      ...command,
      lastError: 'Business day not found or closed',
    } as OutboxRecord)).toBe(true);
    expect(isMissingBusinessDayRecoveryItem({
      ...command,
      commandType: 'CREATE_PAYMENT',
      lastError: 'MISSING_BUSINESS_DAY',
    } as OutboxRecord)).toBe(false);
    expect(isMissingBusinessDayRecoveryItem({
      ...command,
      status: 'blocked',
      lastError: 'Waiting for dependencies: unrelated-command',
    } as OutboxRecord)).toBe(false);
    expect(isMissingBusinessDayRecoveryItem({
      ...command,
      status: 'accepted',
      lastError: 'MISSING_BUSINESS_DAY',
    } as OutboxRecord)).toBe(false);
  });
});

describe('business date validation', () => {
  it('accepts real ISO calendar dates and rejects impossible dates', () => {
    expect(isIsoBusinessDate('2024-02-29')).toBe(true);
    expect(isIsoBusinessDate('2026-12-27')).toBe(true);
    expect(isIsoBusinessDate('2026-02-31')).toBe(false);
    expect(isIsoBusinessDate('2026-13-01')).toBe(false);
    expect(isIsoBusinessDate('2026-2-01')).toBe(false);
  });
});




describe('legacy Load failed transport recovery', () => {
  it('classifies Safari Load failed as retryable transport failure, not UNKNOWN RPC', () => {
    const classification = classifySyncError({ error: 'Load failed' });
    expect(classification.errorClass).toBe('NETWORK');
    expect(classification.failureStage).toBe('TRANSPORT');
    expect(classification.retryEligible).toBe(true);
    expect(isRetryableOutboxError('Load failed')).toBe(true);
    expect(isSafeTransportRetryError('Load failed')).toBe(true);
  });
});

describe('customer identity conflict classification', () => {
  it('classifies the server-side customer identity guard as a non-retryable conflict', () => {
    const classification = classifySyncError({
      error: 'CUSTOMER_PHONE_IDENTITY_REVIEW_REQUIRED [409]: phone is already assigned',
      code: 'P0409',
      postgresSqlstate: 'P0409',
    });
    expect(classification.errorClass).toBe('CONFLICT');
    expect(classification.retryEligible).toBe(false);
    expect(isRetryableOutboxError('CUSTOMER_PHONE_IDENTITY_REVIEW_REQUIRED [409]: phone is already assigned')).toBe(false);
  });
});

describe('safe CREATE_CUSTOMER recovery preflight', () => {
  const customerCommand = {
    commandId: 'customer-create-command',
    commandType: 'CREATE_CUSTOMER',
    aggregateType: 'customers',
    aggregateId: 'new-customer-id',
    payload: { id: 'new-customer-id', name: 'Customer', phone: '0595-212-599' },
    actorAdminId: 'admin-1',
    status: 'rejected',
    lastError: 'Load failed',
    createdAt: '2026-12-01T13:47:32.000Z',
    retryCount: 1,
  } as OutboxRecord;

  it('allows retry only when the authoritative ID and phone are both absent', () => {
    expect(assessCustomerCreateRecovery(customerCommand, [], 'admin-1')).toEqual({ safeToRetry: true });
  });

  it('blocks a phone already attached to a different customer instead of auto-merging', () => {
    expect(assessCustomerCreateRecovery(customerCommand, [
      { id: 'existing-customer-id', phone: '970595212599', status: 'ACTIVE' },
    ], 'admin-1')).toEqual({
      safeToRetry: false,
      reason: 'CUSTOMER_PHONE_MATCH_REQUIRES_REVIEW',
      matchedCustomerIds: ['existing-customer-id'],
    });
  });

  it('blocks an already-existing entity ID even when the phone is different', () => {
    expect(assessCustomerCreateRecovery(customerCommand, [
      { id: 'new-customer-id', phone: '0590000000', status: 'ACTIVE' },
    ], 'admin-1')).toMatchObject({ safeToRetry: false, reason: 'CUSTOMER_ID_ALREADY_EXISTS' });
  });

  it('does not treat deleted customers as active duplicate candidates', () => {
    expect(assessCustomerCreateRecovery(customerCommand, [
      { id: 'deleted-customer-id', phone: '0595212599', status: 'DELETED' },
    ], 'admin-1')).toEqual({ safeToRetry: true });
  });

  it('refuses automatic retry when the phone is absent or the account changed', () => {
    expect(assessCustomerCreateRecovery({
      ...customerCommand,
      payload: { id: 'new-customer-id', name: 'Customer' },
    } as OutboxRecord, [], 'admin-1')).toMatchObject({ safeToRetry: false, reason: 'CUSTOMER_PHONE_MISSING' });
    expect(assessCustomerCreateRecovery(customerCommand, [], 'admin-2')).toMatchObject({ safeToRetry: false, reason: 'ACCOUNT_MISMATCH' });
  });

  it('normalizes common local and international Palestinian mobile formats', () => {
    expect(normalizeCustomerPhoneForRecovery('0595 212 599')).toBe('0595212599');
    expect(normalizeCustomerPhoneForRecovery('+970 59 521 2599')).toBe('0595212599');
  });
});

describe('canonical payment ledger ownership', () => {
  const ledgerRow = {
    eventType: 'PAYMENT',
    referenceId: 'payment-row-id',
    customerId: 'customer-1',
    amountMinor: 1300,
    actorAdminId: 'admin-1',
  };

  it('requires an explicit matching actor on the canonical ledger row', () => {
    expect(isCanonicalPaymentLedgerRow(ledgerRow, 'payment-row-id', 'customer-1', 1300, 'admin-1')).toBe(true);
    expect(isCanonicalPaymentLedgerRow({ ...ledgerRow, actorAdminId: undefined }, 'payment-row-id', 'customer-1', 1300, 'admin-1')).toBe(false);
    expect(isCanonicalPaymentLedgerRow({ ...ledgerRow, actorAdminId: 'admin-2' }, 'payment-row-id', 'customer-1', 1300, 'admin-1')).toBe(false);
  });
});

describe('authoritative applied-payment reconciliation evidence', () => {
  it('does not offer replay for a payment intentionally removed with its deleted customer', () => {
    const deletedCustomerPayment = {
      ...command,
      status: 'rejected',
      lastError: 'PAYMENT_PROOF_REQUIRED: PAYMENT_REMOVED_WITH_DELETED_CUSTOMER',
    } as OutboxRecord;
    expect(isPaymentReconciliationCandidate(deletedCustomerPayment, 2)).toBe(false);
  });

  it('accepts the exact server proof for legacy POST_PAYMENT commands', () => {
    const legacyPostPayment = { ...command, commandType: 'POST_PAYMENT' } as OutboxRecord;
    expect(verifyAppliedPaymentEvidence(legacyPostPayment, proof, 'admin-1')).toEqual({ valid: true });
  });

  it('accepts the exact server proof when the payment row ID differs from the outbox command ID', () => {
    expect(verifyAppliedPaymentEvidence(command, proof, 'admin-1')).toEqual({ valid: true });
  });

  it('compares payment method without case sensitivity', () => {
    expect(verifyAppliedPaymentEvidence(command, { ...proof, paymentMethod: 'cash' }, 'admin-1')).toEqual({ valid: true });
  });

  it('accepts the server-proven canonical payment ID when the local payment ID is corrupt', () => {
    expect(verifyAppliedPaymentEvidence(command, { ...proof, paymentId: 'server-canonical-payment-id' }, 'admin-1')).toEqual({ valid: true });
  });

  it('rejects proof without a canonical payment ID', () => {
    expect(verifyAppliedPaymentEvidence(command, { ...proof, paymentId: '' }, 'admin-1').valid).toBe(false);
  });

  it('uses the command ID as the payment ID only for legacy payloads without an explicit row ID', () => {
    const legacyCommand = {
      ...command,
      payload: { ...(command.payload as Record<string, unknown>), id: undefined },
    } as OutboxRecord;
    const legacyProof = { ...proof, paymentId: command.commandId };
    expect(verifyAppliedPaymentEvidence(legacyCommand, legacyProof, 'admin-1')).toEqual({ valid: true });
  });

  it('refuses missing or negative server proof', () => {
    expect(verifyAppliedPaymentEvidence(command, null, 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...proof, verified: false, reason: 'PAYMENT_NOT_FOUND' }, 'admin-1').valid).toBe(false);
  });

  it('refuses mismatched command, amount, customer, actor, payment method, or reference', () => {
    expect(verifyAppliedPaymentEvidence(command, { ...proof, commandId: 'other' }, 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...proof, amountMinor: 1299 }, 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...proof, customerId: 'customer-2' }, 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, proof, 'admin-2').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...proof, paymentMethod: 'CARD' }, 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...proof, reference: 'different' }, 'admin-1').valid).toBe(false);
  });

  it('refuses missing or duplicate ledger evidence', () => {
    expect(verifyAppliedPaymentEvidence(command, { ...proof, ledgerEntryCount: 0 }, 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...proof, ledgerEntryCount: 2 }, 'admin-1').valid).toBe(false);
    expect(verifyAppliedPaymentEvidence(command, { ...proof, ledgerTotalMinor: 2600 }, 'admin-1').valid).toBe(false);
  });
});


describe('oldest-first safe transport retry ordering', () => {
  const retryCommand = (overrides: Partial<OutboxRecord>): OutboxRecord => ({
    ...command,
    commandId: 'retry-command',
    commandType: 'CREATE_ORDER',
    actorAdminId: 'admin-1',
    status: 'rejected',
    lastError: 'Load failed',
    createdAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  } as OutboxRecord);
  const isMissingDay = (item: OutboxRecord) => String(item.lastError || '').includes('MISSING_BUSINESS_DAY');
  const isBin = (item: OutboxRecord) => String(item.lastError || '').includes('BIN_REQUIRED');

  it('keeps independent transport failures eligible after an older BIN or permanent blocker', () => {
    const commands = [
      retryCommand({ commandId: 'newer-independent', createdAt: '2026-12-01T12:00:00.000Z' }),
      retryCommand({ commandId: 'oldest-bin', createdAt: '2026-12-01T09:00:00.000Z', lastError: 'BIN_REQUIRED' }),
      retryCommand({ commandId: 'permanent', createdAt: '2026-12-01T10:00:00.000Z', lastError: 'INVALID_UUID_IDENTIFIER' }),
    ];
    expect(getOldestFirstSafeRetryCommands(commands, 'admin-1', isMissingDay, isBin).map(item => item.commandId)).toEqual(['newer-independent']);
  });

  it('excludes reset-generation failures while preserving later independent retry candidates', () => {
    const commands = [
      retryCommand({ commandId: 'reset', lastError: 'RESET_GENERATION_MISMATCH' }),
      retryCommand({ commandId: 'after-reset', createdAt: '2026-12-01T11:00:00.000Z' }),
    ];
    expect(getOldestFirstSafeRetryCommands(commands, 'admin-1', isMissingDay, isBin).map(item => item.commandId)).toEqual(['after-reset']);
  });

  it('includes transient server failures but excludes missing RPC endpoints', () => {
    const transient = {
      ...command,
      commandId: 'server-503',
      commandType: 'CREATE_ORDER',
      actorAdminId: 'admin-1',
      status: 'rejected',
      lastError: 'SERVER: HTTP 503 service unavailable',
    } as OutboxRecord;
    const missingApi = {
      ...transient,
      commandId: 'missing-api',
      lastError: 'RPC: HTTP 404 function not found',
    } as OutboxRecord;
    expect(getOldestFirstSafeRetryCommands(
      [transient, missingApi],
      'admin-1',
      () => false,
      () => false
    ).map(item => item.commandId)).toEqual(['server-503']);
  });

  it('never puts failed CREATE_PAYMENT or POST_PAYMENT commands into the generic retry batch', () => {
    const payments = ['CREATE_PAYMENT', 'POST_PAYMENT'].map(commandType => ({
      ...command,
      commandId: 'payment-transport-failure-' + commandType,
      commandType,
      actorAdminId: 'admin-1',
      status: 'rejected',
      lastError: 'Load failed',
    } as OutboxRecord));
    expect(getOldestFirstSafeRetryCommands(
      payments,
      'admin-1',
      () => false,
      () => false
    )).toEqual([]);
  });

  it('does not allow commands from another account or an empty identity into the retry batch', () => {
    const commands = [retryCommand({ actorAdminId: 'admin-2' })];
    expect(getOldestFirstSafeRetryCommands(commands, 'admin-1', isMissingDay, isBin)).toEqual([]);
    expect(getOldestFirstSafeRetryCommands(commands, '', isMissingDay, isBin)).toEqual([]);
  });
});


describe('RPC retry classification', () => {
  it('does not retry missing RPCs, 404 endpoints, SQL validation or integrity errors', () => {
    expect(isRetryableOutboxError('RPC: HTTP 404 function not found')).toBe(false);
    expect(isRetryableOutboxError('RPC: PGRST202 function not found in schema cache')).toBe(false);
    expect(isRetryableOutboxError('RPC: HTTP 400 bad request')).toBe(false);
    expect(isRetryableOutboxError('RPC: SQLSTATE 23505 duplicate key')).toBe(false);
    expect(isRetryableOutboxError('RPC: SQLSTATE 42883 undefined function')).toBe(false);
  });

  it('reports retry eligibility from the actual HTTP status and SQLSTATE', () => {
    expect(classifySyncError({ errorClass: 'RPC', httpStatus: 404, error: 'Function not found' }).retryEligible).toBe(false);
    expect(classifySyncError({ errorClass: 'RPC', httpStatus: 503, error: 'Service unavailable' }).retryEligible).toBe(true);
    expect(classifySyncError({ errorClass: 'AUTHENTICATION', httpStatus: 401, error: 'JWT expired' }).retryEligible).toBe(true);
    expect(classifySyncError({ errorClass: 'AUTHORIZATION', httpStatus: 403, error: 'Permission denied' }).retryEligible).toBe(false);
  });

  it('retries expired sessions but never retries permission denials', () => {
    expect(isRetryableOutboxError('AUTHENTICATION: SQLSTATE 28000 session expired')).toBe(true);
    expect(isRetryableOutboxError('AUTHENTICATION: HTTP 401 JWT expired')).toBe(true);
    expect(isRetryableOutboxError('AUTHENTICATION: HTTP 403 permission denied')).toBe(false);
    expect(isRetryableOutboxError('AUTHENTICATION: SQLSTATE 42501 insufficient privileges')).toBe(false);
  });

  it('fails closed for unclassified permission denials and invalid JWTs', () => {
    expect(isRetryableOutboxError('Authentication failed: HTTP 403 permission denied')).toBe(false);
    expect(isRetryableOutboxError('JWT signature invalid')).toBe(false);
    expect(isRetryableOutboxError('JWT expired')).toBe(true);
  });

  it('retries explicit transient server responses and timeouts', () => {
    expect(isRetryableOutboxError('RPC: HTTP 408 request timeout')).toBe(true);
    expect(isRetryableOutboxError('RPC: HTTP 429 rate limited')).toBe(true);
    expect(isRetryableOutboxError('RPC: HTTP 503 service unavailable')).toBe(true);
    expect(isRetryableOutboxError('SERVER: HTTP 504 gateway timeout')).toBe(true);
    expect(isRetryableOutboxError('RPC: statement timeout')).toBe(true);
    expect(isRetryableOutboxError('NETWORK: Load failed')).toBe(true);
  });
});


describe('payment conflict candidate classification', () => {
  it('requires server proof for legacy POST_PAYMENT commands too', () => {
    expect(isPaymentReconciliationCandidate({
      ...command,
      commandType: 'POST_PAYMENT',
      status: 'rejected',
      lastError: 'NETWORK: Load failed',
    } as OutboxRecord)).toBe(true);
  });

  it('requires server proof for every rejected or conflicting payment before retry', () => {
    expect(isPaymentReconciliationCandidate({
      ...command,
      status: 'rejected',
      lastError: 'NETWORK: Load failed',
    } as OutboxRecord)).toBe(true);
    expect(isPaymentReconciliationCandidate({
      ...command,
      status: 'rejected',
      lastError: 'DATABASE_CONSTRAINT: invalid payment identifier',
    } as OutboxRecord)).toBe(true);
    expect(isPaymentReconciliationCandidate({
      ...command,
      status: 'conflict',
      lastError: 'CONFLICT: Idempotency Conflict',
    } as OutboxRecord)).toBe(true);
  });

  it('fails closed and requires proof when a pending payment has no attempt-history record', () => {
    const pending = {
      ...command,
      status: 'pending',
      retryCount: 0,
    } as OutboxRecord;
    expect(isPaymentReconciliationCandidate(pending)).toBe(true);
    expect(isPaymentReconciliationCandidate(pending, null)).toBe(true);
  });

  it('requires proof for a pending payment explicitly marked after an interrupted attempt', () => {
    expect(isPaymentReconciliationCandidate({
      ...command,
      status: 'pending',
      retryCount: 0,
      lastError: 'PAYMENT_PROOF_REQUIRED: interrupted payment attempt',
    } as OutboxRecord, 0)).toBe(true);
  });

  it('requires proof for a pending payment that had already entered a sync attempt', () => {
    expect(isPaymentReconciliationCandidate({
      ...command,
      status: 'pending',
      retryCount: 0,
    } as OutboxRecord, 1)).toBe(true);
    expect(isPaymentReconciliationCandidate({
      ...command,
      status: 'pending',
      retryCount: 0,
    } as OutboxRecord, 0)).toBe(false);
  });

  it('does not classify a non-payment command as a payment reconciliation candidate', () => {
    expect(isPaymentReconciliationCandidate({
      ...command,
      commandType: 'CREATE_ORDER',
    } as OutboxRecord)).toBe(false);
  });
});




describe('business-day recovery date validation', () => {
  it('accepts a real ISO calendar date', () => {
    expect(isIsoBusinessDate('2026-12-27')).toBe(true);
  });

  it('rejects malformed and impossible calendar dates', () => {
    expect(isIsoBusinessDate('27-12-2026')).toBe(false);
    expect(isIsoBusinessDate('2026-2-07')).toBe(false);
    expect(isIsoBusinessDate('2026-02-30')).toBe(false);
    expect(isIsoBusinessDate('2026-13-01')).toBe(false);
    expect(isIsoBusinessDate('')).toBe(false);
    expect(isIsoBusinessDate(null)).toBe(false);
  });
});
