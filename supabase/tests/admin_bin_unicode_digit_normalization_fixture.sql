-- Minimal isolated fixture for the BIN-normalization migration patch.
-- The production definitions are much larger; these bodies preserve the exact
-- declaration and comparison fragments that the migration must safely patch.

CREATE OR REPLACE FUNCTION public.verify_admin_bin(p_bin text)
RETURNS boolean
LANGUAGE sql
AS $function$
  SELECT false;
$function$;

CREATE OR REPLACE FUNCTION public.assert_my_account_session_active()
RETURNS void
LANGUAGE plpgsql
AS $function$
BEGIN
  RETURN;
END;
$function$;

CREATE OR REPLACE FUNCTION public.verify_admin_bin_with_attempt_tracking__session_guarded_impl(p_bin text)
RETURNS jsonb
LANGUAGE plpgsql
AS $function$
DECLARE
  v_admin_id uuid; v_bin_hash text; v_is_active boolean;
  v_failed_attempts integer := 0; v_status text := 'ACTIVE'; v_is_correct boolean := false;
BEGIN
  IF p_bin IS NOT NULL AND length(trim(p_bin)) >= 4 AND trim(p_bin) ~ '^[0-9]{4,}$' THEN
    v_is_correct := crypt(trim(p_bin), v_bin_hash) = v_bin_hash;
  END IF;
  RETURN jsonb_build_object('success', v_is_correct, 'status', v_status,
    'remaining_attempts', 3, 'failed_attempts', v_failed_attempts);
END;
$function$;

CREATE OR REPLACE FUNCTION public.review_qr_payment_submission(
  p_submission_id uuid,
  p_action text,
  p_bin text DEFAULT NULL::text,
  p_rejection_reason text DEFAULT NULL::text,
  p_approved_amount_minor bigint DEFAULT NULL::bigint
)
RETURNS jsonb
LANGUAGE plpgsql
AS $function$
DECLARE
  v_invalid_allocations integer := 0;
  v_overallocated_items integer := 0;
  v_action text := upper(trim(coalesce(p_action, '')));
BEGIN
  IF v_action = 'APPROVE' AND public.verify_admin_bin(p_bin) IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'status', 'BIN_INVALID', 'error', 'BIN_INVALID');
  END IF;
  RETURN jsonb_build_object('success', true);
END;
$function$;
