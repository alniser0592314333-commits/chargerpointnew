-- Keep the deep-delete change-feed cleanup on indexed paths even when its
-- predicate combines entity IDs, direct customer ownership, and text fallback.
CREATE INDEX IF NOT EXISTS idx_change_log_entity_id
  ON public.change_log (entity_id);

CREATE INDEX IF NOT EXISTS idx_change_log_payload_customer_id
  ON public.change_log ((payload->>'customer_id'));

CREATE INDEX IF NOT EXISTS idx_processed_commands_aggregate_id
  ON public.processed_commands (aggregate_id);
