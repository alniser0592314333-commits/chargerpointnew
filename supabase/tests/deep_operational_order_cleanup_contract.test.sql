-- Contract checks for the deep operational order cleanup migration.
DO $test$
DECLARE
  v_oid oid;
BEGIN
  IF to_regprocedure('public.admin_get_day_orders_for_cleanup(date)') IS NULL
     OR to_regprocedure('public.admin_preview_order_cleanup(date,uuid[],uuid[])') IS NULL
     OR to_regprocedure('public.admin_execute_order_cleanup(date,uuid[],uuid[],text,text,uuid)') IS NULL THEN
    RAISE EXCEPTION 'Deep cleanup RPC contract is incomplete';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid='public.order_cleanup_operations'::regclass AND relrowsecurity
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid='public.order_cleanup_archive'::regclass AND relrowsecurity
  ) THEN
    RAISE EXCEPTION 'Cleanup evidence tables must have RLS enabled';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='public.financial_ledger'::regclass
      AND conname IN ('financial_ledger_order_id_fkey','financial_ledger_order_item_id_fkey')
  ) THEN
    RAISE EXCEPTION 'Financial ledger must retain historical UUID references without operational FKs';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid='public.orders'::regclass AND tgname='trg_change_capture' AND NOT tgisinternal
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid='public.order_items'::regclass AND tgname='trg_change_capture' AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'Physical order deletion must emit canonical change-log tombstones';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='admin_bin_session_proofs'
      AND column_name='consumed_at'
  ) THEN
    RAISE EXCEPTION 'Session-bound BIN proof consumption is required';
  END IF;

  v_oid := to_regprocedure('public.admin_execute_order_cleanup(date,uuid[],uuid[],text,text,uuid)');
  IF has_function_privilege('anon',v_oid,'EXECUTE') THEN
    RAISE EXCEPTION 'Anonymous users must not execute deep cleanup';
  END IF;
  IF NOT has_function_privilege('authenticated',v_oid,'EXECUTE') THEN
    RAISE EXCEPTION 'Authenticated RPC grant is missing';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema='public'
      AND table_name IN ('order_cleanup_operations','order_cleanup_archive','order_cleanup_goal_adjustments')
      AND grantee IN ('anon','authenticated')
  ) THEN
    RAISE EXCEPTION 'Cleanup archive tables must not be directly readable by app roles';
  END IF;
END;
$test$;
