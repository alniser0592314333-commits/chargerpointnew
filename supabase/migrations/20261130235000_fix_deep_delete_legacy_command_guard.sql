BEGIN;

-- Narrow the legacy processed-command blocker without weakening cross-customer
-- protection. Old CREATE_CUSTOMER / UPDATE_CUSTOMER commands legitimately have
-- NULL aggregate_id; they are safe only when their explicit customerId is the
-- exact target. Every other NULL aggregate remains blocked.
DO $migration$
DECLARE
  v_definition text;
  v_old text := $old$pc.aggregate_id IS NULL
        OR NOT (pc.aggregate_id=ANY(v_entity_ids))$old$;
  v_new text := $new$(pc.aggregate_id IS NULL AND NOT (
          pc.command_type IN ('CREATE_CUSTOMER','UPDATE_CUSTOMER')
          AND pc.result_payload->>'customerId'=p_customer_id::text
        ))
        OR (pc.aggregate_id IS NOT NULL AND NOT (pc.aggregate_id=ANY(v_entity_ids)) )$new$;
BEGIN
  v_definition := pg_get_functiondef(
    'public.admin_preview_customer_deep_delete(uuid)'::regprocedure
  );

  IF position(v_old IN v_definition)=0 THEN
    RAISE EXCEPTION 'Expected legacy processed_commands guard was not found; refusing to patch an unexpected function definition';
  END IF;

  v_definition := replace(v_definition,v_old,v_new);
  EXECUTE v_definition;
END
$migration$;

COMMIT;
