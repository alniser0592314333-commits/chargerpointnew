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
  IF TG_OP <> 'INSERT' THEN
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

REVOKE ALL ON FUNCTION public.guard_customer_create_identity() FROM PUBLIC, anon, authenticated;
