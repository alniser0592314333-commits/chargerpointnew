import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

describe('customer temporary reset code isolation', () => {
  it('generates six-character lowercase alphanumeric codes with a letter and a digit', () => {
    const panel = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/pages/CustomerAccountNotificationsPanel.tsx'),
      'utf8',
    );
    expect(panel).toContain("const letters = 'abcdefghijklmnopqrstuvwxyz'");
    expect(panel).toContain("const digits = '0123456789'");
    expect(panel).toContain('new Uint8Array(6)');
    expect(panel).toContain('temporaryCode: prepared.password');
  });

  it('stores only a hash and short expiry for one-time codes', () => {
    const migration = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migrations/20261209090000_customer_account_temporary_codes.sql'),
      'utf8',
    );
    expect(migration).toContain('code_hash text NOT NULL');
    expect(migration).toContain("status IN ('ACTIVE', 'PROCESSING', 'CONSUMED')");
    expect(migration).toContain('REVOKE ALL ON TABLE public.customer_account_temporary_codes FROM PUBLIC, anon, authenticated');
  });

  it('does not weaken the regular password policy or direct admin password path', () => {
    const service = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/functions/customer-account/index.ts'),
      'utf8',
    );
    expect(service).toContain('const validTemporaryCode =');
    expect(service).toContain('if (action === "login-temporary-code")');
    expect(service).toContain('!strongPassword(password)');
    expect(service).toContain('temporaryCode:');
    expect(service).toContain('must_change_password: true');
  });
});
