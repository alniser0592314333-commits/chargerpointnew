import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

describe('recursive canonical change-log secret redaction', () => {
  const migrationPath = path.resolve(process.cwd(), 'supabase/migrations/20261206080000_extend_sensitive_change_payload_redaction.sql');
  const previousMigrationPath = path.resolve(process.cwd(), 'supabase/migrations/20261206075612_redact_sensitive_change_log_payloads.sql');

  it('extends the existing recursive redactor for legacy BIN aliases and local-only markers', () => {
    expect(fs.existsSync(previousMigrationPath)).toBe(true);
    expect(fs.existsSync(migrationPath)).toBe(true);
    const sql = fs.readFileSync(migrationPath, 'utf8');
    expect(sql).toContain('CREATE OR REPLACE FUNCTION public._cp_redact_sensitive_change_payload(p_value jsonb)');
    expect(sql).toContain('public._cp_redact_sensitive_change_payload(entry.value)');
    expect(sql).toContain('public._cp_redact_sensitive_change_payload(item.value)');
    expect(sql).toContain("'admin_bin'");
    expect(sql).toContain("'deferbinverification'");
    expect(sql).toContain("'offlinependingapproval'");
  });

  it('removes the temporary trigger and recursively scrubs historical change-log payloads', () => {
    const sql = fs.readFileSync(migrationPath, 'utf8');
    expect(sql).toContain('DROP TRIGGER IF EXISTS trg_redact_sensitive_change_log_payload ON public.change_log;');
    expect(sql).toContain('DROP FUNCTION IF EXISTS public.redact_sensitive_change_log_payload();');
    expect(sql).toContain('UPDATE public.change_log');
    expect(sql).toContain('payload IS DISTINCT FROM public._cp_redact_sensitive_change_payload(payload)');
    expect(sql).not.toContain('UPDATE public.payments');
    expect(sql).not.toContain('UPDATE public.financial_ledger');
  });
});

describe('local diagnostic credential redaction', () => {
  it('redacts camelCase BIN and local-only authorization markers', () => {
    const source = fs.readFileSync(path.resolve(process.cwd(), 'src/infrastructure/sync/syncDiagnosticExport.ts'), 'utf8');
    expect(source).toContain('admin.?bin');
    expect(source).toContain('defer.?bin.?verification');
    expect(source).toContain('offline.?pending.?approval');
  });
});
