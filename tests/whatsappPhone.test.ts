import { describe, expect, it } from 'vitest';
import { buildWhatsAppRecoveryDestinations } from '../supabase/functions/_shared/whatsappPhone';

describe('buildWhatsAppRecoveryDestinations', () => {
  it('removes exactly one local trunk zero and creates both country-code variants', () => {
    expect(buildWhatsAppRecoveryDestinations('0592314333')).toEqual([
      { prefix: '+970', phone: '+970592314333' },
      { prefix: '+972', phone: '+972592314333' },
    ]);
  });

  it('accepts common local formatting without changing the national number', () => {
    expect(buildWhatsAppRecoveryDestinations('059 231 4333').map((x) => x.phone)).toEqual([
      '+970592314333', '+972592314333',
    ]);
  });

  it('rejects international, malformed, and non-mobile values', () => {
    for (const value of ['+970592314333', '970592314333', '059231433', '05923143333', '0292314333', null, 592314333]) {
      expect(buildWhatsAppRecoveryDestinations(value)).toEqual([]);
    }
  });
});
