-- Short-lived one-time customer reset codes. These are never Supabase Auth passwords.
CREATE TABLE IF NOT EXISTS public.customer_account_temporary_codes (
  customer_id uuid PRIMARY KEY REFERENCES public.customer_account_links(customer_id) ON DELETE CASCADE,
  code_hash text NOT NULL CHECK (code_hash ~ '^[a-f0-9]{64}$'),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PROCESSING', 'CONSUMED')),
  processing_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

CREATE INDEX IF NOT EXISTS customer_account_temporary_codes_expiry_idx
  ON public.customer_account_temporary_codes(expires_at);

ALTER TABLE public.customer_account_temporary_codes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_account_temporary_codes FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.customer_account_temporary_codes TO service_role;
