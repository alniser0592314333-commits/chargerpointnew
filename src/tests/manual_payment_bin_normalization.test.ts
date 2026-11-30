import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { normalizeBinDigits } from '../utils/normalizeBinDigits';

describe('manual payment BIN input normalization', () => {
  it('maps Arabic-Indic, Persian, and full-width digits to ASCII without altering ordinary digits', () => {
    expect(normalizeBinDigits('١٢٣٤')).toBe('1234');
    expect(normalizeBinDigits('۱۲۳۴')).toBe('1234');
    expect(normalizeBinDigits('１２３４')).toBe('1234');
    expect(normalizeBinDigits('12٣٤')).toBe('1234');
    expect(normalizeBinDigits(' ١٢٣٤ ')).toBe(' 1234 ');
  });

  it('keeps malformed characters visible for server-side rejection', () => {
    expect(normalizeBinDigits('١٢٣x٤')).toBe('123x4');
  });

  it('keeps the manual payment form bound to normalized numeric input and explicit server errors', () => {
    const pagePath = path.resolve(process.cwd(), 'src/components/pages/FinancialPendingPaymentsPage.tsx');
    const source = fs.readFileSync(pagePath, 'utf8');
    expect(source).toContain("import { normalizeBinDigits } from '../../utils/normalizeBinDigits'");
    expect(source).toContain('normalizeBinDigits(e.target.value)');
    expect(source).toContain('inputMode="numeric"');
    expect(source).toContain("data?.error || data?.status");
    expect(source).toContain('BIN_INVALID');
  });

  it('keeps the database verifier normalizing equivalent Unicode digits before crypt comparison', () => {
    const migrationPath = path.resolve(
      process.cwd(),
      'supabase/migrations/20261130130000_normalize_admin_bin_input_digits.sql'
    );
    const migration = fs.readFileSync(migrationPath, 'utf8');
    expect(migration).toContain('v_normalized_bin := translate');
    expect(migration).toContain('crypt(v_normalized_bin, v_bin_hash)');
    expect(migration).toContain('٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹０１２３４５６７８９');
  });
});
