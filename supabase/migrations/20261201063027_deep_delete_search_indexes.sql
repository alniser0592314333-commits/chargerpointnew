-- Accelerate the JSON/text reference scans used by the transactional deep-customer
-- preview and delete routines. UUID references are long enough for pg_trgm to
-- support the existing leading-wildcard LIKE predicates without changing their
-- fail-closed matching semantics.
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

CREATE INDEX IF NOT EXISTS idx_change_log_payload_trgm
  ON public.change_log USING gin ((payload::text) public.gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_processed_commands_result_payload_trgm
  ON public.processed_commands USING gin ((result_payload::text) public.gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_sarah_task_history_steps_trgm
  ON public.sarah_ai_task_history USING gin ((steps::text) public.gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_sarah_tasks_state_trgm
  ON public.sarah_ai_tasks USING gin ((state::text) public.gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_sarah_action_request_payload_trgm
  ON public.sarah_ai_action_idempotency USING gin ((request_payload::text) public.gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_sarah_action_result_trgm
  ON public.sarah_ai_action_idempotency USING gin ((result::text) public.gin_trgm_ops);

-- Index the child-side references traversed by the same delete transaction.
CREATE INDEX IF NOT EXISTS idx_payments_customer_id
  ON public.payments (customer_id);

CREATE INDEX IF NOT EXISTS idx_payment_allocations_payment_id
  ON public.payment_allocations (payment_id);

CREATE INDEX IF NOT EXISTS idx_payment_allocations_order_id
  ON public.payment_allocations (order_id);

CREATE INDEX IF NOT EXISTS idx_payment_allocations_order_item_id
  ON public.payment_allocations (order_item_id);

CREATE INDEX IF NOT EXISTS idx_order_cleanup_archive_customer_id
  ON public.order_cleanup_archive (customer_id);

CREATE INDEX IF NOT EXISTS idx_order_cleanup_archive_original_entity_id
  ON public.order_cleanup_archive (original_entity_id);
