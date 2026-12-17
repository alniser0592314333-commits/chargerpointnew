/**
 * Normalize the local Palestinian mobile number used by customer records.
 * Example: 0592314333 -> +970592314333 and +972592314333.
 * Only the single leading trunk zero is removed; all remaining digits are preserved.
 */
export type WhatsAppDestination = { prefix: '+970' | '+972'; phone: string };

export function buildWhatsAppRecoveryDestinations(rawPhone: unknown): WhatsAppDestination[] {
  if (typeof rawPhone !== 'string') return [];
  const digits = rawPhone.replace(/[\s().-]/g, '');
  if (!/^05[0-9]{8}$/.test(digits)) return [];
  const nationalSignificantNumber = digits.slice(1);
  return [
    { prefix: '+970', phone: '+970' + nationalSignificantNumber },
    { prefix: '+972', phone: '+972' + nationalSignificantNumber },
  ];
}
