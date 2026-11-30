-- Normalize Arabic, Persian, and full-width numeric keyboard input before
-- comparing an administrator BIN hash. Stored hashes and attempt/lockout
-- behavior remain unchanged; only equivalent decimal digit glyphs are mapped
-- to ASCII digits before the existing crypt() comparison.

DO $migration$
DECLARE
  v_def text;
  v_old text;
  v_new text;
BEGIN
  v_def := pg_catalog.pg_get_functiondef(
    'public.verify_admin_bin_with_attempt_tracking__session_guarded_impl(text)'::regprocedure
  );

  IF pg_catalog.strpos(v_def, 'v_normalized_bin text') = 0 THEN
    v_old := 'v_admin_id uuid; v_bin_hash text; v_is_active boolean;';
    v_new := v_old || ' v_normalized_bin text;';
    IF pg_catalog.strpos(v_def, v_old) = 0 THEN
      RAISE EXCEPTION 'Admin BIN normalization declaration patch did not match';
    END IF;
    v_def := pg_catalog.replace(v_def, v_old, v_new);
  END IF;

  IF pg_catalog.strpos(v_def, 'v_normalized_bin := translate') = 0 THEN
    v_old := $old$
  IF p_bin IS NOT NULL AND length(trim(p_bin)) >= 4 AND trim(p_bin) ~ '^[0-9]{4,}$' THEN
    v_is_correct := crypt(trim(p_bin), v_bin_hash) = v_bin_hash;
  END IF;
$old$;
    v_new := $new$
  -- Android keyboards may emit Arabic-Indic, Persian, or full-width digits.
  -- Map equivalent decimal glyphs to ASCII before the existing hash check.
  v_normalized_bin := translate(
    trim(coalesce(p_bin, '')),
    '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹０１２３４５６７８９',
    '012345678901234567890123456789'
  );
  IF v_normalized_bin ~ '^[0-9]{4,}$' THEN
    v_is_correct := crypt(v_normalized_bin, v_bin_hash) = v_bin_hash;
  END IF;
$new$;
    IF pg_catalog.strpos(v_def, v_old) = 0 THEN
      RAISE EXCEPTION 'Admin BIN normalization comparison patch did not match';
    END IF;
    v_def := pg_catalog.replace(v_def, v_old, v_new);
  END IF;

  EXECUTE v_def;
END
$migration$;
