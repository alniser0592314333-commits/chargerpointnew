BEGIN;

DO $$
DECLARE
  v_trigger_definition text;
  v_secret_columns integer;
  v_customer_id uuid := gen_random_uuid();
  v_whatsapp_request_id uuid := gen_random_uuid();
  v_manual_request_id uuid := gen_random_uuid();
  v_conversation_count integer;
  v_message_count integer;
BEGIN
  IF to_regclass('public.customer_whatsapp_conversations') IS NULL
     OR to_regclass('public.customer_whatsapp_messages') IS NULL THEN
    RAISE EXCEPTION 'WhatsApp recovery inbox tables are missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_class WHERE oid = 'public.customer_whatsapp_conversations'::regclass
      AND relrowsecurity AND relforcerowsecurity
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_class WHERE oid = 'public.customer_whatsapp_messages'::regclass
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
  IF v_trigger_definition IS NULL
     OR position('customer_whatsapp_create_recovery_thread' IN v_trigger_definition) = 0 THEN
    RAISE EXCEPTION 'WhatsApp recovery request trigger is missing or misbound';
  END IF;

  SELECT count(*) INTO v_secret_columns
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'customer_whatsapp_messages'
    AND column_name IN ('otp', 'otp_code', 'access_token', 'app_secret', 'full_phone_number');
  IF v_secret_columns <> 0 THEN
    RAISE EXCEPTION 'Recovery inbox must not add secret or OTP storage columns';
  END IF;

  INSERT INTO public.customers(id, name, phone)
  VALUES (v_customer_id, 'Inbox fixture customer', '0590000000');
  INSERT INTO public.customer_account_reset_requests(id, customer_id, recovery_method)
  VALUES
    (v_whatsapp_request_id, v_customer_id, 'WHATSAPP_AUTO'),
    (v_manual_request_id, v_customer_id, 'MANUAL');

  SELECT count(*) INTO v_conversation_count
  FROM public.customer_whatsapp_conversations
  WHERE customer_id = v_customer_id AND channel = 'WHATSAPP' AND purpose = 'ACCOUNT_RECOVERY';
  IF v_conversation_count <> 1 THEN
    RAISE EXCEPTION 'Expected exactly one WhatsApp recovery thread per customer, got %', v_conversation_count;
  END IF;

  SELECT count(*) INTO v_message_count
  FROM public.customer_whatsapp_messages
  WHERE reset_request_id = v_whatsapp_request_id;
  IF v_message_count <> 2 THEN
    RAISE EXCEPTION 'Expected one request and one recovery-code timeline entry, got %', v_message_count;
  END IF;

  SELECT count(*) INTO v_message_count
  FROM public.customer_whatsapp_messages
  WHERE reset_request_id = v_manual_request_id;
  IF v_message_count <> 0 THEN
    RAISE EXCEPTION 'Manual recovery requests must not create WhatsApp conversations';
  END IF;
END;
$$;

ROLLBACK;
