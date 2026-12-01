-- Add customer foreign-key indexes for remaining low-volume tables touched by
-- the deep-delete transaction. This keeps future growth from reintroducing scans.
CREATE INDEX IF NOT EXISTS idx_native_push_devices_customer_id
  ON public.native_push_devices (customer_id);
CREATE INDEX IF NOT EXISTS idx_sarah_customer_lookup_proofs_customer_id
  ON public.sarah_ai_customer_lookup_proofs (customer_id);
CREATE INDEX IF NOT EXISTS idx_customer_activity_customer_id
  ON public.customer_activity (customer_id);
CREATE INDEX IF NOT EXISTS idx_customer_delivery_push_logs_customer_id
  ON public.customer_delivery_push_logs (customer_id);
CREATE INDEX IF NOT EXISTS idx_customer_jawwal_biometric_authorizations_customer_id
  ON public.customer_jawwal_biometric_authorizations (customer_id);
CREATE INDEX IF NOT EXISTS idx_customer_requests_customer_id
  ON public.customer_requests (customer_id);
CREATE INDEX IF NOT EXISTS idx_notifications_customer_id
  ON public.notifications (customer_id);
CREATE INDEX IF NOT EXISTS idx_sarah_financial_reconciliation_customer_id
  ON public.sarah_ai_financial_reconciliation_runs (customer_id);
