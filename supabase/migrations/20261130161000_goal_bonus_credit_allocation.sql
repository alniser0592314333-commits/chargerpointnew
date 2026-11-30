-- Track goal-bonus consumption separately from cash payments.
-- BONUS remains an immutable credit source; CREDIT_USED/CREDIT_RELEASED are
-- explicit ledger movements and the allocation table links that source to items.

CREATE TABLE IF NOT EXISTS public.goal_bonus_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bonus_ledger_id uuid NOT NULL REFERENCES public.financial_ledger(id) ON DELETE RESTRICT,
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  order_item_id uuid NOT NULL REFERENCES public.order_items(id) ON DELETE RESTRICT,
  allocated_amount_minor bigint NOT NULL CHECK (allocated_amount_minor > 0),
  released_amount_minor bigint NOT NULL DEFAULT 0 CHECK (released_amount_minor >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT goal_bonus_allocations_release_lte_allocated
    CHECK (released_amount_minor <= allocated_amount_minor),
  CONSTRAINT goal_bonus_allocations_source_item_key
    UNIQUE (bonus_ledger_id, order_item_id)
);

CREATE INDEX IF NOT EXISTS goal_bonus_allocations_customer_item_idx
  ON public.goal_bonus_allocations(customer_id, order_item_id);

ALTER TABLE public.goal_bonus_allocations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.goal_bonus_allocations FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.refresh_item_payment_status_with_goal_bonus(p_item_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_charge bigint;
  v_paid bigint;
  v_status text;
BEGIN
  SELECT oi.final_charge_snapshot_minor
    INTO v_charge
  FROM public.order_items oi
  WHERE oi.id = p_item_id
    AND oi.deleted_at IS NULL
    AND oi.financial_status = 'RECOGNIZED'
    AND oi.operational_status <> 'CANCELLED';

  IF NOT FOUND THEN RETURN; END IF;

  SELECT
    COALESCE((SELECT sum(pa.allocated_amount_minor)
              FROM public.payment_allocations pa
              WHERE pa.order_item_id = p_item_id), 0)
    +
    COALESCE((SELECT sum(gba.allocated_amount_minor - gba.released_amount_minor)
              FROM public.goal_bonus_allocations gba
              WHERE gba.order_item_id = p_item_id), 0)
    INTO v_paid;

  v_status := CASE
    WHEN v_paid >= v_charge THEN 'PAID'
    WHEN v_paid > 0 THEN 'PARTIALLY_PAID'
    ELSE 'UNPAID'
  END;

  UPDATE public.order_items
  SET payment_status = v_status,
      updated_at = now(),
      version = version + 1
  WHERE id = p_item_id
    AND payment_status IS DISTINCT FROM v_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.apply_customer_goal_bonus_credit(p_customer_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_source record;
  v_item record;
  v_source_remaining bigint;
  v_item_due bigint;
  v_apply bigint;
  v_allocation_id uuid;
  v_applied_total bigint := 0;
BEGIN
  -- Serialize every credit allocation for one customer, including concurrent
  -- bonus completion and delivery/payment transactions.
  PERFORM 1 FROM public.customers c WHERE c.id = p_customer_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'CUSTOMER_NOT_FOUND'); END IF;

  FOR v_source IN
    SELECT fl.id, fl.amount_minor
    FROM public.financial_ledger fl
    WHERE fl.customer_id = p_customer_id
      AND fl.event_type = 'BONUS'
      AND fl.amount_minor > 0
    ORDER BY fl.created_at, fl.id
  LOOP
    SELECT v_source.amount_minor
      - COALESCE(sum(gba.allocated_amount_minor - gba.released_amount_minor), 0)
      INTO v_source_remaining
    FROM public.goal_bonus_allocations gba
    WHERE gba.bonus_ledger_id = v_source.id;

    IF v_source_remaining IS NULL THEN
      v_source_remaining := v_source.amount_minor;
    END IF;
    IF v_source_remaining <= 0 THEN CONTINUE; END IF;

    FOR v_item IN
      SELECT oi.id, oi.order_id, oi.final_charge_snapshot_minor, oi.created_at,
        COALESCE((
          SELECT sum(pa.allocated_amount_minor)
          FROM public.payment_allocations pa
          WHERE pa.order_item_id = oi.id
        ), 0)
        + COALESCE((
          SELECT sum(gba.allocated_amount_minor - gba.released_amount_minor)
          FROM public.goal_bonus_allocations gba
          WHERE gba.order_item_id = oi.id
        ), 0) AS already_covered
      FROM public.order_items oi
      JOIN public.orders o ON o.id = oi.order_id
      WHERE o.customer_id = p_customer_id
        AND oi.deleted_at IS NULL
        AND oi.financial_status = 'RECOGNIZED'
        AND oi.operational_status <> 'CANCELLED'
        AND oi.final_charge_snapshot_minor > 0
      ORDER BY oi.created_at, oi.id
      FOR UPDATE OF oi
    LOOP
      EXIT WHEN v_source_remaining <= 0;
      v_item_due := GREATEST(0, v_item.final_charge_snapshot_minor - v_item.already_covered);
      IF v_item_due <= 0 THEN CONTINUE; END IF;

      v_apply := LEAST(v_source_remaining, v_item_due);
      INSERT INTO public.goal_bonus_allocations(
        bonus_ledger_id, customer_id, order_id, order_item_id,
        allocated_amount_minor, released_amount_minor
      )
      VALUES (
        v_source.id, p_customer_id, v_item.order_id, v_item.id, v_apply, 0
      )
      ON CONFLICT (bonus_ledger_id, order_item_id)
      DO UPDATE SET
        allocated_amount_minor = public.goal_bonus_allocations.allocated_amount_minor + EXCLUDED.allocated_amount_minor,
        updated_at = now()
      RETURNING id INTO v_allocation_id;

      INSERT INTO public.financial_ledger(
        id, event_type, amount_minor, customer_id, order_id, order_item_id,
        reference_id, linked_ledger_id, metadata
      )
      VALUES (
        gen_random_uuid(), 'CREDIT_USED', -v_apply, p_customer_id, v_item.order_id,
        v_item.id, v_source.id, v_source.id,
        jsonb_build_object(
          'source', 'GOAL_BONUS',
          'bonusLedgerId', v_source.id,
          'allocationId', v_allocation_id,
          'orderItemId', v_item.id
        )
      );

      PERFORM public.refresh_item_payment_status_with_goal_bonus(v_item.id);
      v_source_remaining := v_source_remaining - v_apply;
      v_applied_total := v_applied_total + v_apply;
    END LOOP;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'applied_minor', v_applied_total);
END;
$function$;

CREATE OR REPLACE FUNCTION public.release_goal_bonus_credit_for_item(p_item_id uuid, p_reason text)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_item record;
  v_allocation record;
  v_release bigint;
  v_total bigint := 0;
BEGIN
  SELECT oi.id, oi.order_id, o.customer_id
    INTO v_item
  FROM public.order_items oi
  JOIN public.orders o ON o.id = oi.order_id
  WHERE oi.id = p_item_id
  FOR UPDATE OF oi;

  IF NOT FOUND THEN RETURN 0; END IF;

  PERFORM 1 FROM public.customers c WHERE c.id = v_item.customer_id FOR UPDATE;

  FOR v_allocation IN
    SELECT gba.id, gba.bonus_ledger_id, gba.allocated_amount_minor, gba.released_amount_minor
    FROM public.goal_bonus_allocations gba
    WHERE gba.order_item_id = p_item_id
      AND gba.allocated_amount_minor > gba.released_amount_minor
    ORDER BY gba.created_at DESC, gba.id DESC
    FOR UPDATE
  LOOP
    v_release := v_allocation.allocated_amount_minor - v_allocation.released_amount_minor;
    UPDATE public.goal_bonus_allocations
    SET released_amount_minor = allocated_amount_minor,
        updated_at = now()
    WHERE id = v_allocation.id;

    INSERT INTO public.financial_ledger(
      event_type, amount_minor, customer_id, order_id, order_item_id,
      reference_id, linked_ledger_id, metadata
    )
    VALUES (
      'CREDIT_RELEASED', v_release, v_item.customer_id, v_item.order_id,
      p_item_id, v_allocation.bonus_ledger_id, v_allocation.bonus_ledger_id,
      jsonb_build_object(
        'source', 'GOAL_BONUS',
        'reason', left(coalesce(p_reason, 'ITEM_NO_LONGER_ELIGIBLE'), 80),
        'allocationId', v_allocation.id
      )
    );

    v_total := v_total + v_release;
  END LOOP;

  RETURN v_total;
END;
$function$;

CREATE OR REPLACE FUNCTION public.trg_apply_goal_bonus_credit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_customer_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'financial_ledger' THEN
    IF NEW.event_type = 'BONUS' AND NEW.amount_minor > 0 THEN
      PERFORM public.apply_customer_goal_bonus_credit(NEW.customer_id);
    END IF;
    RETURN NEW;
  END IF;

  SELECT o.customer_id INTO v_customer_id
  FROM public.orders o
  WHERE o.id = NEW.order_id;

  IF NEW.deleted_at IS NOT NULL
     OR NEW.operational_status = 'CANCELLED'
     OR NEW.financial_status = 'REVERSED' THEN
    PERFORM public.release_goal_bonus_credit_for_item(
      NEW.id,
      CASE
        WHEN NEW.deleted_at IS NOT NULL THEN 'ITEM_SOFT_DELETED'
        WHEN NEW.operational_status = 'CANCELLED' THEN 'ITEM_CANCELLED'
        ELSE 'ITEM_FINANCIAL_REVERSAL'
      END
    );
  ELSIF NEW.deleted_at IS NULL
     AND NEW.financial_status = 'RECOGNIZED'
     AND NEW.operational_status <> 'CANCELLED' THEN
    PERFORM public.apply_customer_goal_bonus_credit(v_customer_id);
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_apply_goal_bonus_credit_after_bonus ON public.financial_ledger;
CREATE TRIGGER trg_apply_goal_bonus_credit_after_bonus
AFTER INSERT ON public.financial_ledger
FOR EACH ROW
WHEN (NEW.event_type = 'BONUS' AND NEW.amount_minor > 0)
EXECUTE FUNCTION public.trg_apply_goal_bonus_credit();

DROP TRIGGER IF EXISTS trg_apply_goal_bonus_credit_after_item_change ON public.order_items;
CREATE TRIGGER trg_apply_goal_bonus_credit_after_item_change
AFTER UPDATE OF financial_status, operational_status, deleted_at ON public.order_items
FOR EACH ROW
WHEN (
  OLD.financial_status IS DISTINCT FROM NEW.financial_status
  OR OLD.operational_status IS DISTINCT FROM NEW.operational_status
  OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
)
EXECUTE FUNCTION public.trg_apply_goal_bonus_credit();

REVOKE ALL ON FUNCTION public.apply_customer_goal_bonus_credit(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.release_goal_bonus_credit_for_item(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.refresh_item_payment_status_with_goal_bonus(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.trg_apply_goal_bonus_credit() FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.goal_bonus_allocations IS
  'Auditable allocation of immutable goal BONUS ledger credits to recognized order items; separate from cash payment allocations.';
