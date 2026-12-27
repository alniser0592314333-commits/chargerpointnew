-- Runtime contract for the customer-create duplicate guard migration.
BEGIN;

-- Seed an existing customer outside the canonical create RPC.
INSERT INTO public.customers (
  id, name, phone, status, notes, debt_limit_minor, charger_fee_exempt, is_active
) VALUES (
  'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
  'Existing customer',
  '0595-212-599',
  'ACTIVE',
  '',
  0,
  FALSE,
  TRUE
);

DO $$
BEGIN
  BEGIN
    PERFORM public.execute_canonical_sync_command(
      'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb',
      'CREATE_CUSTOMER',
      jsonb_build_object(
        'id', 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb',
        'name', 'Existing customer',
        'phone', '+970 59 521 2599',
        'notes', '',
        'debtLimitMinor', 0,
        'chargerFeeExempt', FALSE
      ),
      'hash-duplicate',
      'device-test',
      NULL
    );
    RAISE EXCEPTION 'Expected duplicate phone and name to be rejected';
  EXCEPTION
    WHEN SQLSTATE 'P0409' THEN
      NULL;
  END;

  IF EXISTS (
    SELECT 1 FROM public.customers
    WHERE id = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
  ) THEN
    RAISE EXCEPTION 'Duplicate customer row was inserted';
  END IF;
END;
$$;

-- A shared phone number for a different named customer is not proof of a
-- duplicate identity and remains allowed.
SELECT public.execute_canonical_sync_command(
  'eeeeeeee-5555-4555-8555-eeeeeeeeeeee',
  'CREATE_CUSTOMER',
  jsonb_build_object(
    'id', 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee',
    'name', 'Different household member',
    'phone', '+970 59 521 2599',
    'notes', '',
    'debtLimitMinor', 0,
    'chargerFeeExempt', FALSE
  ),
  'hash-shared-phone',
  'device-test',
  NULL
);

-- Exact same-ID create replay is allowed; it cannot create a second row.
SELECT public.execute_canonical_sync_command(
  'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
  'CREATE_CUSTOMER',
  jsonb_build_object(
    'id', 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
    'name', 'Existing customer',
    'phone', '0595-212-599',
    'notes', '',
    'debtLimitMinor', 0,
    'chargerFeeExempt', FALSE
  ),
  'hash-exact-replay',
  'device-test',
  NULL
);

DO $$
BEGIN
  BEGIN
    PERFORM public.execute_canonical_sync_command(
      'cccccccc-3333-4333-8333-cccccccccccc',
      'CREATE_CUSTOMER',
      jsonb_build_object(
        'id', 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
        'name', 'Different customer payload',
        'phone', '0595-212-599',
        'notes', '',
        'debtLimitMinor', 0,
        'chargerFeeExempt', FALSE
      ),
      'hash-changed-replay',
      'device-test',
      NULL
    );
    RAISE EXCEPTION 'Expected changed same-ID create replay to be rejected';
  EXCEPTION
    WHEN SQLSTATE 'P0409' THEN
      NULL;
  END;
END;
$$;

-- A deleted customer does not reserve a phone number.
INSERT INTO public.customers (
  id, name, phone, status, notes, debt_limit_minor, charger_fee_exempt, is_active
) VALUES (
  'dddddddd-4444-4444-8444-dddddddddddd',
  'Deleted customer',
  '0599-111-222',
  'DELETED',
  '',
  0,
  FALSE,
  FALSE
);

SELECT public.execute_canonical_sync_command(
  'ffffffff-6666-4666-8666-ffffffffffff',
  'CREATE_CUSTOMER',
  jsonb_build_object(
    'id', 'ffffffff-6666-4666-8666-ffffffffffff',
    'name', 'New active customer',
    'phone', '0599-111-222',
    'notes', '',
    'debtLimitMinor', 0,
    'chargerFeeExempt', FALSE
  ),
  'hash-deleted-phone',
  'device-test',
  NULL
);

ROLLBACK;
