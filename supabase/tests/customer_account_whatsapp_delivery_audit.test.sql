DO $$
DECLARE
  v_event_constraint text;
BEGIN
  IF to_regclass('public.customer_account_whatsapp_deliveries') IS NULL THEN
    RAISE EXCEPTION 'WhatsApp delivery audit table is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid = 'public.customer_account_whatsapp_deliveries'::regclass
      AND relrowsecurity
  ) THEN
    RAISE EXCEPTION 'WhatsApp delivery audit table must have RLS enabled';
  END IF;

  IF has_table_privilege('anon', 'public.customer_account_whatsapp_deliveries', 'SELECT')
     OR has_table_privilege('authenticated', 'public.customer_account_whatsapp_deliveries', 'SELECT')
     OR has_table_privilege('anon', 'public.customer_account_whatsapp_deliveries', 'INSERT')
     OR has_table_privilege('authenticated', 'public.customer_account_whatsapp_deliveries', 'INSERT')
     OR has_table_privilege('anon', 'public.customer_account_whatsapp_deliveries', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.customer_account_whatsapp_deliveries', 'UPDATE')
     OR has_table_privilege('anon', 'public.customer_account_whatsapp_deliveries', 'DELETE')
     OR has_table_privilege('authenticated', 'public.customer_account_whatsapp_deliveries', 'DELETE') THEN
    RAISE EXCEPTION 'Browser roles must not access WhatsApp delivery audit rows';
  END IF;

  IF NOT has_table_privilege('service_role', 'public.customer_account_whatsapp_deliveries', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.customer_account_whatsapp_deliveries', 'INSERT')
     OR NOT has_table_privilege('service_role', 'public.customer_account_whatsapp_deliveries', 'UPDATE')
     OR NOT has_table_privilege('service_role', 'public.customer_account_whatsapp_deliveries', 'DELETE') THEN
    RAISE EXCEPTION 'service_role must own WhatsApp delivery audit operations';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'customer_account_reset_requests'
      AND column_name = 'recovery_method'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'customer_account_reset_requests'
      AND column_name = 'whatsapp_delivery_status'
  ) THEN
    RAISE EXCEPTION 'Reset requests are missing WhatsApp routing state';
  END IF;

  SELECT pg_get_constraintdef(oid) INTO v_event_constraint
  FROM pg_constraint
  WHERE conrelid = 'public.customer_account_events'::regclass
    AND conname = 'customer_account_events_event_type_check';

  IF v_event_constraint IS NULL
     OR position('WHATSAPP_RESET_AUTO_REQUESTED' IN v_event_constraint) = 0
     OR position('WHATSAPP_RESET_DELIVERED' IN v_event_constraint) = 0
     OR position('WHATSAPP_RESET_MANUAL_REVIEW' IN v_event_constraint) = 0 THEN
    RAISE EXCEPTION 'Customer account event constraint must allow all WhatsApp recovery audit events';
  END IF;
END;
$$;
