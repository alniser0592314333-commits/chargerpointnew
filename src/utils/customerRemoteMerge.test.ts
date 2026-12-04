import { describe, expect, it } from 'vitest';
import { mergeCustomerRemoteDelta, shouldApplyCustomerRemoteDelta } from './customerRemoteMerge';
import type { CustomerEntity } from '../domain/models';

const prior = {
  id: 'customer-1', name: 'مؤيد العطاونة', phone: '0590000000', status: 'ACTIVE',
  isActive: true, notes: 'ملاحظة', debtLimitMinor: 2000, chargerFeeExempt: false,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', version: 4,
} as CustomerEntity;

describe('mergeCustomerRemoteDelta', () => {
  it('preserves the customer name when a protected-setting patch omits it', () => {
    const result = mergeCustomerRemoteDelta(prior, { id: prior.id, chargerFeeExempt: true }, prior.id, 5);
    expect(result.name).toBe('مؤيد العطاونة');
    expect(result.phone).toBe(prior.phone);
    expect(result.notes).toBe(prior.notes);
    expect(result.chargerFeeExempt).toBe(true);
  });

  it('preserves the prior name when an incoming name is null, empty, or whitespace', () => {
    for (const name of [null, '', '   ']) {
      expect(mergeCustomerRemoteDelta(prior, { name }, prior.id, 5).name).toBe(prior.name);
    }
  });

  it('does not create a customer from a partial event when no canonical base exists', () => {
    expect(shouldApplyCustomerRemoteDelta(undefined, { id: prior.id, chargerFeeExempt: true })).toBe(false);
    expect(shouldApplyCustomerRemoteDelta(undefined, { id: prior.id, name: 'مؤيد العطاونة' })).toBe(true);
  });

  it('allows a later authoritative full snapshot to populate the customer after a skipped partial event', () => {
    const full = mergeCustomerRemoteDelta(undefined, {
      id: prior.id, name: 'مؤيد العطاونة', phone: prior.phone, notes: prior.notes,
      is_active: true, debt_limit_minor: 2000, charger_fee_exempt: true,
      created_at: prior.createdAt, updated_at: prior.updatedAt,
    }, prior.id, 5);
    expect(full.name).toBe('مؤيد العطاونة');
    expect(full.phone).toBe(prior.phone);
  });

  it('does not alter fields omitted from a partial patch', () => {
    const result = mergeCustomerRemoteDelta(prior, { chargerFeeExempt: true }, prior.id, 5);
    expect(result).toMatchObject({
      name: prior.name, phone: prior.phone, notes: prior.notes,
      debtLimitMinor: prior.debtLimitMinor, isActive: prior.isActive,
      createdAt: prior.createdAt,
    });
  });
});
