import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { isCustomerTemporaryCode, makeCustomerTemporaryCode } from '../services/customerTemporaryCode';

describe('customer temporary reset code isolation', () => {
  it('generates exactly six lowercase alphanumeric characters with a letter and a digit', () => {
    for (let i = 0; i < 1000; i++) {
      const code = makeCustomerTemporaryCode();
      expect(code).toMatch(/^[a-z0-9]{6}$/);
      expect(code).toMatch(/[a-z]/);
      expect(code).toMatch(/[0-9]/);
      expect(isCustomerTemporaryCode(code)).toBe(true);
    }
    expect(isCustomerTemporaryCode('ABC123')).toBe(false);
    expect(isCustomerTemporaryCode('abcdef')).toBe(false);
    expect(isCustomerTemporaryCode('123456')).toBe(false);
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
    expect(service).toContain('rawPassword(input.temporaryCode)');
    expect(service).toContain('!strongPassword(password)');
    expect(service).toContain('must_change_password: true');
    expect(service).toContain('hashTemporaryCode(temporaryCode, serviceSecret)');
    expect(service).toContain('in("status", ["ACTIVE", "PROCESSING"])');
    expect(service).toContain('new Date(now.getTime() + 15 * 60 * 1000)');
    expect(service).toContain('admin.auth.admin.updateUserById(link.auth_user_id, { password })');
  });

  it('keeps the customer-selected password minimum at eight characters', () => {
    const page = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/pages/CustomerAccountPage.tsx'),
      'utf8',
    );
    expect(page).toContain('value.length >= 8 && value.length <= 128');
    expect(page).toContain("useTemporaryCode ? 'login-temporary-code' : 'login'");
    expect(page).toContain('useTemporaryCode ? { token: loginToken, temporaryCode: password } : { token: loginToken, password }');
  });
});
