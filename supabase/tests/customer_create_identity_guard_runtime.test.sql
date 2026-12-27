-- Runtime contract for the customer-create duplicate guard migration.
BEGIN;

SELECT pg_catalog.set_config('chargerpoint.sync_command_type', 'CREATE_CUSTOMER', TRUE);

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
    INSERT INTO public.customers (
      id, name, phone, status, notes, debt_limit_minor, charger_fee_exempt, is_active
    ) VALUES (
      'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb',
      'Existing customer',
      '+970 59 521 2599',
      'ACTIVE',
      '',
      0,
      FALSE,
      TRUE
    );
    RAISE EXCEPTION 'Expected duplicate phone insert to be rejected';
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

-- A shared phone number for a different named customer is not treated as
-- proof of duplicate identity by the database guard.
INSERT INTO public.customers (
  id, name, phone, status, notes, debt_limit_minor, charger_fee_exempt, is_active
) VALUES (
  'eeeeeeee-5555-4555-8555-eeeeeeeeeeee',
  'Different household member',
  '+970 59 521 2599',
  'ACTIVE',
  '',
  0,
  FALSE,
  TRUE
);

-- Exact same-ID replay is allowed; it cannot create a second row.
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
)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  phone = EXCLUDED.phone,
  status = EXCLUDED.status,
  notes = EXCLUDED.notes,
  debt_limit_minor = EXCLUDED.debt_limit_minor,
  charger_fee_exempt = EXCLUDED.charger_fee_exempt,
  is_active = EXCLUDED.is_active;

DO $$
BEGIN
  BEGIN
    INSERT INTO public.customers (
      id, name, phone, status, notes, debt_limit_minor, charger_fee_exempt, is_active
    ) VALUES (
      'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
      'Different customer payload',
      '0595-212-599',
      'ACTIVE',
      '',
      0,
      FALSE,
      TRUE
    )
    ON CONFLICT (id) DO UPDATE SET
      name = EXCLUDED.name,
      phone = EXCLUDED.phone,
      status = EXCLUDED.status,
      notes = EXCLUDED.notes,
      debt_limit_minor = EXCLUDED.debt_limit_minor,
      charger_fee_exempt = EXCLUDED.charger_fee_exempt,
      is_active = EXCLUDED.is_active;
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
  'cccccccc-3333-4333-8333-cccccccccccc',
  'Deleted customer',
  '0599-111-222',
  'DELETED',
  '',
  0,
  FALSE,
  FALSE
);
INSERT INTO public.customers (
  id, name, phone, status, notes, debt_limit_minor, charger_fee_exempt, is_active
) VALUES (
  'dddddddd-4444-4444-8444-dddddddddddd',
  'New active customer',
  '0599-111-222',
  'ACTIVE',
  '',
  0,
  FALSE,
  TRUE
);

ROLLBACK;
