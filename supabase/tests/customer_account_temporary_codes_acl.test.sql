DO $$
BEGIN
  IF to_regclass('public.customer_account_temporary_codes') IS NULL THEN
    RAISE EXCEPTION 'temporary customer code table is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'customer_account_temporary_codes'
      AND c.relrowsecurity
  ) THEN
    RAISE EXCEPTION 'temporary customer code table must have RLS enabled';
  END IF;

  IF has_table_privilege('anon', 'public.customer_account_temporary_codes', 'SELECT')
     OR has_table_privilege('authenticated', 'public.customer_account_temporary_codes', 'SELECT')
     OR has_table_privilege('anon', 'public.customer_account_temporary_codes', 'INSERT')
     OR has_table_privilege('authenticated', 'public.customer_account_temporary_codes', 'INSERT')
     OR has_table_privilege('anon', 'public.customer_account_temporary_codes', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.customer_account_temporary_codes', 'UPDATE')
     OR has_table_privilege('anon', 'public.customer_account_temporary_codes', 'DELETE')
     OR has_table_privilege('authenticated', 'public.customer_account_temporary_codes', 'DELETE') THEN
    RAISE EXCEPTION 'temporary customer codes must not be accessible to browser roles';
  END IF;

  IF NOT has_table_privilege('service_role', 'public.customer_account_temporary_codes', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.customer_account_temporary_codes', 'INSERT')
     OR NOT has_table_privilege('service_role', 'public.customer_account_temporary_codes', 'UPDATE')
     OR NOT has_table_privilege('service_role', 'public.customer_account_temporary_codes', 'DELETE') THEN
    RAISE EXCEPTION 'service_role must own the temporary code workflow';
  END IF;
END;
$$;
