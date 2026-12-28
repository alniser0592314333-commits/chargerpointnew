-- Prevent concurrent or replayed customer creation from silently creating a
-- second active customer with the same normalized Palestinian mobile number.
-- Existing duplicate phone records are deliberately left untouched for manual review.
CREATE OR REPLACE FUNCTION public.guard_customer_create_identity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_existing public.customers%ROWTYPE;
  v_phone_digits TEXT;
  v_existing_phone_digits TEXT;
BEGIN
  IF TG_OP <> 'INSERT'
     OR COALESCE(pg_catalog.current_setting('chargerpoint.sync_command_type', TRUE), '') <> 'CREATE_CUSTOMER' THEN
    RETURN NEW;
  END IF;

  -- If this ID already exists, permit only an exact replay of its create payload.
  -- A changed row is a conflict, not permission to overwrite an existing customer.
  SELECT *
  INTO v_existing
  FROM public.customers
  WHERE id = NEW.id
  FOR UPDATE;

  IF FOUND THEN
    v_existing_phone_digits := NULLIF(regexp_replace(COALESCE(v_existing.phone, ''), '[^0-9]', '', 'g'), '');
    v_phone_digits := NULLIF(regexp_replace(COALESCE(NEW.phone, ''), '[^0-9]', '', 'g'), '');

    IF v_existing_phone_digits LIKE '00970%' THEN
      v_existing_phone_digits := substring(v_existing_phone_digits FROM 6);
    ELSIF v_existing_phone_digits LIKE '970%' THEN
      v_existing_phone_digits := substring(v_existing_phone_digits FROM 4);
    END IF;
    IF length(v_existing_phone_digits) = 9 AND left(v_existing_phone_digits, 1) = '5' THEN
      v_existing_phone_digits := '0' || v_existing_phone_digits;
    END IF;

    IF v_phone_digits LIKE '00970%' THEN
      v_phone_digits := substring(v_phone_digits FROM 6);
    ELSIF v_phone_digits LIKE '970%' THEN
      v_phone_digits := substring(v_phone_digits FROM 4);
    END IF;
    IF length(v_phone_digits) = 9 AND left(v_phone_digits, 1) = '5' THEN
      v_phone_digits := '0' || v_phone_digits;
    END IF;

    IF v_existing.name IS DISTINCT FROM NEW.name
       OR v_existing_phone_digits IS DISTINCT FROM v_phone_digits
       OR COALESCE(v_existing.notes, '') IS DISTINCT FROM COALESCE(NEW.notes, '')
       OR COALESCE(v_existing.debt_limit_minor, 0) IS DISTINCT FROM COALESCE(NEW.debt_limit_minor, 0)
       OR COALESCE(v_existing.charger_fee_exempt, FALSE) IS DISTINCT FROM COALESCE(NEW.charger_fee_exempt, FALSE)
       OR COALESCE(v_existing.status, 'ACTIVE') IS DISTINCT FROM COALESCE(NEW.status, 'ACTIVE')
       OR COALESCE(v_existing.is_active, TRUE) IS DISTINCT FROM COALESCE(NEW.is_active, TRUE) THEN
      RAISE EXCEPTION 'CUSTOMER_IDENTITY_REVIEW_REQUIRED [409]: customer ID already exists with different canonical data'
        USING ERRCODE = 'P0409';
    END IF;

    RETURN NEW;
  END IF;

  v_phone_digits := NULLIF(regexp_replace(COALESCE(NEW.phone, ''), '[^0-9]', '', 'g'), '');
  IF v_phone_digits IS NULL THEN
    RETURN NEW;
  END IF;

  IF v_phone_digits LIKE '00970%' THEN
    v_phone_digits := substring(v_phone_digits FROM 6);
  ELSIF v_phone_digits LIKE '970%' THEN
    v_phone_digits := substring(v_phone_digits FROM 4);
  END IF;
  IF length(v_phone_digits) = 9 AND left(v_phone_digits, 1) = '5' THEN
    v_phone_digits := '0' || v_phone_digits;
  END IF;

  -- Serialize creates for the same normalized phone so two devices cannot both
  -- pass the duplicate check concurrently.
  PERFORM pg_advisory_xact_lock(hashtextextended('customers:phone:' || v_phone_digits, 0));

  IF EXISTS (
    SELECT 1
    FROM public.customers c
    WHERE c.id <> NEW.id
      AND COALESCE(c.status, 'ACTIVE') <> 'DELETED'
      AND pg_catalog.lower(pg_catalog.regexp_replace(pg_catalog.btrim(COALESCE(c.name, '')), '[[:space:]]+', ' ', 'g'))
          = pg_catalog.lower(pg_catalog.regexp_replace(pg_catalog.btrim(COALESCE(NEW.name, '')), '[[:space:]]+', ' ', 'g'))
      AND (
        CASE
          WHEN regexp_replace(COALESCE(c.phone, ''), '[^0-9]', '', 'g') LIKE '00970%'
            THEN substring(regexp_replace(COALESCE(c.phone, ''), '[^0-9]', '', 'g') FROM 6)
          WHEN regexp_replace(COALESCE(c.phone, ''), '[^0-9]', '', 'g') LIKE '970%'
            THEN substring(regexp_replace(COALESCE(c.phone, ''), '[^0-9]', '', 'g') FROM 4)
          WHEN length(regexp_replace(COALESCE(c.phone, ''), '[^0-9]', '', 'g')) = 9
               AND left(regexp_replace(COALESCE(c.phone, ''), '[^0-9]', '', 'g'), 1) = '5'
            THEN '0' || regexp_replace(COALESCE(c.phone, ''), '[^0-9]', '', 'g')
          ELSE regexp_replace(COALESCE(c.phone, ''), '[^0-9]', '', 'g')
        END
      ) = v_phone_digits
  ) THEN
    RAISE EXCEPTION 'CUSTOMER_PHONE_IDENTITY_REVIEW_REQUIRED [409]: phone is already assigned to another active customer'
      USING ERRCODE = 'P0409';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_guard_customer_create_identity ON public.customers;
CREATE TRIGGER trg_guard_customer_create_identity
BEFORE INSERT ON public.customers
FOR EACH ROW
EXECUTE FUNCTION public.guard_customer_create_identity();


-- Mark the canonical command type only for the duration of this RPC call so the
-- customer identity trigger is scoped to the canonical CREATE_CUSTOMER path.
CREATE OR REPLACE FUNCTION public.execute_canonical_sync_command(
  p_command_id UUID,
  p_command_type TEXT,
  p_payload JSONB,
  p_payload_hash TEXT DEFAULT 'no_hash',
  p_device_id TEXT DEFAULT 'default_device',
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_previous_sync_command_type TEXT;
  v_result JSONB;
  v_bin TEXT;
BEGIN
  v_previous_sync_command_type := pg_catalog.current_setting('chargerpoint.sync_command_type', TRUE);
  PERFORM pg_catalog.set_config('chargerpoint.sync_command_type', p_command_type, TRUE);

  IF p_command_type IN ('POST_PAYMENT', 'CREATE_PAYMENT', 'CREATE_CUSTOMER_CREDIT') THEN
    v_bin := NULLIF(
      pg_catalog.btrim(COALESCE(p_payload->>'bin', p_payload->>'adminBin', '')),
      ''
    );

    IF v_bin IS NULL OR v_bin !~ '^[0-9]{4,}$' THEN
      RAISE EXCEPTION 'Authorization required: BIN is required for %', p_command_type
        USING ERRCODE = 'P4004';
    END IF;

    IF public.verify_admin_bin(v_bin) IS NOT TRUE THEN
      RAISE EXCEPTION 'Invalid BIN: Security verification failed'
        USING ERRCODE = 'P0003';
    END IF;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('chargerpointnew:change_log:commit_order', 0)
  );

  v_result := public.execute_canonical_sync_command_unlocked(
    p_command_id,
    p_command_type,
    p_payload,
    p_payload_hash,
    p_device_id,
    p_actor_id
  );

  PERFORM pg_catalog.set_config(
    'chargerpoint.sync_command_type',
    COALESCE(v_previous_sync_command_type, ''),
    TRUE
  );
  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_customer_create_identity() FROM PUBLIC, anon, authenticated;
