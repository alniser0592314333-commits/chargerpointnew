DO $$
DECLARE
  v_trigger_definition text;
  v_body_columns integer;
BEGIN
  IF to_regclass('public.customer_whatsapp_conversations') IS NULL
     OR to_regclass('public.customer_whatsapp_messages') IS NULL THEN
    RAISE EXCEPTION 'WhatsApp recovery inbox tables are missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid = 'public.customer_whatsapp_conversations'::regclass
      AND relrowsecurity AND relforcerowsecurity
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid = 'public.customer_whatsapp_messages'::regclass
      AND relrowsecurity AND relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'WhatsApp inbox tables must enforce RLS';
  END IF;

  IF has_table_privilege('anon', 'public.customer_whatsapp_conversations', 'SELECT')
     OR has_table_privilege('authenticated', 'public.customer_whatsapp_conversations', 'SELECT')
     OR has_table_privilege('anon', 'public.customer_whatsapp_messages', 'SELECT')
     OR has_table_privilege('authenticated', 'public.customer_whatsapp_messages', 'SELECT') THEN
    RAISE EXCEPTION 'Browser roles must not read WhatsApp recovery inbox tables directly';
  END IF;

  IF NOT has_table_privilege('service_role', 'public.customer_whatsapp_conversations', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.customer_whatsapp_messages', 'INSERT')
     OR NOT has_table_privilege('service_role', 'public.customer_whatsapp_messages', 'UPDATE') THEN
    RAISE EXCEPTION 'service_role must be able to operate the recovery inbox';
  END IF;

  SELECT pg_get_triggerdef(t.oid) INTO v_trigger_definition
  FROM pg_trigger t
  WHERE t.tgrelid = 'public.customer_account_reset_requests'::regclass
    AND t.tgname = 'customer_whatsapp_recovery_thread_after_insert'
    AND NOT t.tgisinternal;

  IF v_trigger_definition IS NULL THEN
    RAISE EXCEPTION 'WhatsApp recovery conversation trigger is missing';
  END IF;

  IF position('customer_whatsapp_create_recovery_thread' IN v_trigger_definition) = 0 THEN
    RAISE EXCEPTION 'Recovery trigger is not bound to its expected function';
  END IF;

  SELECT count(*) INTO v_body_columns
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'customer_whatsapp_messages'
    AND column_name IN ('otp', 'otp_code', 'access_token', 'app_secret', 'full_phone_number');

  IF v_body_columns <> 0 THEN
    RAISE EXCEPTION 'Recovery inbox must not add secret or OTP storage columns';
  END IF;
END;
$$;
