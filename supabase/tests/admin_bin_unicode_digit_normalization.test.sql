-- Isolated contract test for the deployed admin BIN verifier normalization.
DO $test$
DECLARE
  v_normalized text;
  v_definition text;
  v_review_definition text;
BEGIN
  v_normalized := translate(
    '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹０１２３４５６７８９',
    '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹０１２３４５６７８９',
    '012345678901234567890123456789'
  );
  IF v_normalized <> '012345678901234567890123456789' THEN
    RAISE EXCEPTION 'Arabic/Persian/full-width digit normalization failed: %', v_normalized;
  END IF;

  v_definition := pg_catalog.pg_get_functiondef(
    'public.verify_admin_bin_with_attempt_tracking__session_guarded_impl(text)'::regprocedure
  );
  IF pg_catalog.strpos(v_definition, 'v_normalized_bin := translate') = 0
     OR pg_catalog.strpos(v_definition, 'crypt(v_normalized_bin, v_bin_hash)') = 0 THEN
    RAISE EXCEPTION 'The authoritative BIN verifier does not normalize digits before hash comparison';
  END IF;
  IF pg_catalog.strpos(v_definition, 'v_failed_attempts') = 0
     OR pg_catalog.strpos(v_definition, 'v_status') = 0
     OR pg_catalog.strpos(v_definition, 'remaining_attempts') = 0 THEN
    RAISE EXCEPTION 'Existing BIN attempt tracking and lockout state variables were not preserved';
  END IF;

  v_review_definition := pg_catalog.pg_get_functiondef(
    'public.review_qr_payment_submission(uuid,text,text,text,bigint)'::regprocedure
  );
  IF pg_catalog.strpos(v_review_definition, 'verify_admin_bin_with_attempt_tracking__session_guarded_impl') = 0
     OR pg_catalog.strpos(v_review_definition, 'remaining_attempts') = 0
     OR pg_catalog.strpos(v_review_definition, 'assert_my_account_session_active') = 0
     OR pg_catalog.strpos(v_review_definition, 'COALESCE(v_bin_result->>''status''') = 0 THEN
    RAISE EXCEPTION 'Manual payment approval does not preserve authoritative BIN lockout details';
  END IF;
END
$test$;
