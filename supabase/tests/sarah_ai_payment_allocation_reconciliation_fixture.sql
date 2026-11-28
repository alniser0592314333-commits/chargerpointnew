-- Disposable financial tables/columns for Sarah payment-allocation reconciliation tests.
-- This fixture is used only by the isolated PostgreSQL migration workflow.
ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS payment_status text NOT NULL DEFAULT 'UNPAID',
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS financially_recognized_at timestamptz;

CREATE TABLE IF NOT EXISTS public.payments (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES public.customers(id),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  payment_method text NOT NULL DEFAULT 'CASH',
  reference text,
  actor_admin_id uuid,
  command_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.payment_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES public.payments(id),
  order_item_id uuid REFERENCES public.order_items(id),
  order_id uuid REFERENCES public.orders(id),
  allocated_amount_minor bigint NOT NULL CHECK (allocated_amount_minor > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (order_item_id IS NOT NULL OR order_id IS NOT NULL)
);

-- The provider-migration harness has no real administrator BIN secret store.
-- Keep this deterministic test double isolated to the disposable CI database.
CREATE OR REPLACE FUNCTION public.verify_admin_bin(p_bin text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT p_bin='1234';
$function$;
