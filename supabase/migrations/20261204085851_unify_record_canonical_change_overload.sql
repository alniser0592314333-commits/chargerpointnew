-- Route the legacy varchar overload through the canonical text overload.
-- The text overload performs sensitive-field redaction and same-transaction
-- entity/version deduplication. Previously this overload inserted a second,
-- unredacted partial customer event beside the full AFTER UPDATE trigger event.
CREATE OR REPLACE FUNCTION public.record_canonical_change(
  p_entity_type character varying,
  p_entity_id uuid,
  p_action character varying,
  p_payload jsonb,
  p_version integer DEFAULT 1
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  RETURN public.record_canonical_change(
    p_entity_type::text,
    p_entity_id,
    p_action::text,
    COALESCE(p_payload, '{}'::jsonb),
    COALESCE(p_version, 1)
  );
END;
$function$;

-- Historical rows created through the legacy overload bypassed the redactor.
-- Strip sensitive keys in-place while preserving each change sequence and all
-- non-sensitive audit fields. No customer, order, or financial table is touched.
UPDATE public.change_log
SET payload = public._cp_redact_sensitive_change_payload(payload)
WHERE payload IS DISTINCT FROM public._cp_redact_sensitive_change_payload(payload);
