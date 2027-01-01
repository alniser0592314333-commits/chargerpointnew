import { describe, expect, it } from 'vitest';
import { AuthorizationContext } from '../application/authContext';
import { FinalUseCases } from '../application/useCases';
import { clearTransientBinCredential, getTransientBinCredential } from '../infrastructure/sync/binAuthorization';

const actor = {
  id: 'admin-payment-test',
  username: 'admin',
  fullName: 'Admin',
  role: 'SUPER_ADMIN' as const,
  permissions: ['finance:create-payment'] as any[],
  isSuperAdmin: true,
};

function makeUseCases(options: { failCommand?: boolean } = {}) {
  const recorded: any[] = [];
  const overlays: any[] = [];
  const snapshots: any[] = [];
  let overlaySequence = 0;
  const useCases = new FinalUseCases({
    customerRepo: { findById: async () => ({ id: 'customer-1', isActive: true }) },
    ledgerRepo: { findByCustomer: async () => [] },
    paymentRepo: { findAllAllocations: async () => [] },
    overlayRepo: { getNextSequence: async () => ++overlaySequence },
    transactionManager: {
      runInTransaction: async (work: any) => {
        // Stage every write and publish it only if the transaction callback
        // completes. This mirrors IndexedDB's commit/abort boundary.
        const stagedRecords: any[] = [];
        const stagedOverlays: any[] = [];
        const stagedSnapshots: any[] = [];
        const result = work({
          commandRepo: {
            record: (...args: any[]) => {
              if (options.failCommand) throw new Error('SIMULATED_OUTBOX_WRITE_FAILURE');
              stagedRecords.push(args);
            },
          },
          overlayRepo: { saveWithTx: (overlay: any) => stagedOverlays.push(overlay) },
          mutationSnapshotRepo: { capture: (...args: any[]) => stagedSnapshots.push(args) },
        });
        recorded.push(...stagedRecords);
        overlays.push(...stagedOverlays);
        snapshots.push(...stagedSnapshots);
        return result;
      },
    },
  } as any);
  return { useCases, recorded, overlays, snapshots };
}

describe('offline customer payment BIN enforcement', () => {
  it('requires and verifies a BIN before an online payment can be queued', async () => {
    const { useCases, recorded, overlays, snapshots } = makeUseCases();
    const auth = new AuthorizationContext(actor, async (bin) => bin === '1234');

    await expect(
      useCases.recordPayment(auth, crypto.randomUUID(), 'customer-1', 500, 'CASH')
    ).rejects.toThrow(/BIN/i);
    expect(recorded).toHaveLength(0);
    expect(overlays).toHaveLength(0);
    expect(snapshots).toHaveLength(0);

    const commandId = crypto.randomUUID();
    const result = await useCases.recordPayment(
      auth, commandId, 'customer-1', 500, 'CASH', undefined, undefined, '1234'
    );
    expect(result.success).toBe(true);
    expect(getTransientBinCredential(commandId, actor.id)).toBe('1234');
    expect(recorded[0]?.[1]).toBe('CREATE_PAYMENT');
    expect(recorded[0]?.[2]).toMatchObject({ requiresBinAuthorization: true });
    expect(recorded[0]?.[2]).not.toHaveProperty('bin');
    expect(recorded[0]?.[2]).not.toHaveProperty('deferBinVerification');
    expect(overlays).toHaveLength(2);
    expect(snapshots).toHaveLength(1);
    clearTransientBinCredential(commandId, actor.id);
  });

  it('does not leave payment or ledger projections when the atomic Outbox write fails', async () => {
    const { useCases, recorded, overlays, snapshots } = makeUseCases({ failCommand: true });
    const auth = new AuthorizationContext(actor, async (bin) => bin === '1234');
    const commandId = crypto.randomUUID();

    await expect(
      useCases.recordPayment(auth, commandId, 'customer-1', 500, 'CASH', undefined, undefined, '1234')
    ).rejects.toThrow('SIMULATED_OUTBOX_WRITE_FAILURE');

    expect(recorded).toHaveLength(0);
    expect(overlays).toHaveLength(0);
    expect(snapshots).toHaveLength(0);
    expect(getTransientBinCredential(commandId, actor.id)).toBeNull();
  });

  it('allows an offline local projection only when explicitly marked for deferred BIN verification', async () => {
    const { useCases, recorded, overlays, snapshots } = makeUseCases();
    const auth = new AuthorizationContext(actor);

    const result = await useCases.recordPayment(
      auth,
      crypto.randomUUID(),
      'customer-1',
      500,
      'CASH',
      undefined,
      undefined,
      '1234',
      { deferBinVerification: true }
    );

    expect(result.success).toBe(true);
    expect(recorded[0]?.[1]).toBe('CREATE_PAYMENT');
    expect(recorded[0]?.[2]).toMatchObject({ requiresBinAuthorization: true });
    expect(recorded[0]?.[2]).not.toHaveProperty('bin');
    expect(recorded[0]?.[2]).not.toHaveProperty('deferBinVerification');
    expect(overlays).toHaveLength(0);
    expect(snapshots).toHaveLength(0);
  });

  it('does not allow the deferred flag to bypass BIN verification on a normal online call', async () => {
    const { useCases, recorded } = makeUseCases();
    const auth = new AuthorizationContext(actor);

    await expect(
      useCases.recordPayment(
        auth, crypto.randomUUID(), 'customer-1', 500, 'CASH', undefined, undefined, '',
        { deferBinVerification: false }
      )
    ).rejects.toThrow(/BIN/i);
    expect(recorded).toHaveLength(0);
  });
});
