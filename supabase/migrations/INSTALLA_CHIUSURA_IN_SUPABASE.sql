-- STEP: chiusura definitiva inventario (eseguire UNA VOLTA in Supabase SQL Editor).
-- Le righe di inventario e PV-STOCK NON vengono aggiornate dalla chiusura.
-- La fotografia JSON immutabile conserva i dati del report approvati.

CREATE TABLE IF NOT EXISTS public.inventory_closures (
  inventory_header_id uuid PRIMARY KEY REFERENCES public.inventories_headers(id) ON DELETE RESTRICT,
  pv_id uuid NOT NULL REFERENCES public.pvs(id),
  closed_by_username text NOT NULL,
  closed_at timestamptz NOT NULL DEFAULT now(),
  snapshot jsonb NOT NULL,
  CONSTRAINT inventory_closure_snapshot_object CHECK (jsonb_typeof(snapshot) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_inventory_closures_pv ON public.inventory_closures(pv_id, closed_at DESC);
ALTER TABLE public.inventory_closures ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.inventory_closures FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.inventory_closures TO service_role;

-- Impedisce di sovrascrivere o cancellare una chiusura gia' registrata.
CREATE OR REPLACE FUNCTION public.protect_inventory_closure()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION 'Chiusura definitiva: modifica o eliminazione non consentita';
END;
$$;
DROP TRIGGER IF EXISTS trg_protect_inventory_closure ON public.inventory_closures;
CREATE TRIGGER trg_protect_inventory_closure
BEFORE UPDATE OR DELETE ON public.inventory_closures
FOR EACH ROW EXECUTE FUNCTION public.protect_inventory_closure();

-- Serializza le ricontate e i confronti rispetto alla chiusura.
-- Il lock della testata evita richieste che entrano mentre un inventario si chiude.
CREATE OR REPLACE FUNCTION public.prevent_closed_inventory_history()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE v_header uuid;
BEGIN
  IF TG_TABLE_NAME = 'inventory_recount_requests' THEN
    v_header := NEW.inventory_header_id;
  ELSE
    v_header := NEW.inventory_header_id;
  END IF;
  IF v_header IS NOT NULL THEN
    PERFORM 1 FROM public.inventories_headers h WHERE h.id = v_header FOR UPDATE;
    IF EXISTS (SELECT 1 FROM public.inventory_closures c WHERE c.inventory_header_id = v_header) THEN
      RAISE EXCEPTION 'Inventario gia chiuso: nuove ricontate e comparazioni non consentite';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_no_recount_after_closure ON public.inventory_recount_requests;
CREATE TRIGGER trg_no_recount_after_closure
BEFORE INSERT OR UPDATE ON public.inventory_recount_requests
FOR EACH ROW EXECUTE FUNCTION public.prevent_closed_inventory_history();
DROP TRIGGER IF EXISTS trg_no_check_after_closure ON public.stock_history_checks;
CREATE TRIGGER trg_no_check_after_closure
BEFORE INSERT ON public.stock_history_checks
FOR EACH ROW EXECUTE FUNCTION public.prevent_closed_inventory_history();

CREATE OR REPLACE FUNCTION public.close_inventory_snapshot(
  p_header_id uuid,
  p_username text,
  p_snapshot jsonb,
  p_expected_check_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_header record;
  v_actual_check_ids uuid[];
  v_closed_at timestamptz;
BEGIN
  IF p_header_id IS NULL OR NULLIF(btrim(p_username), '') IS NULL
     OR p_snapshot IS NULL OR jsonb_typeof(p_snapshot) <> 'object'
     OR (p_snapshot->>'available') IS DISTINCT FROM 'true'
     OR p_snapshot->'header'->>'id' IS DISTINCT FROM p_header_id::text
     OR jsonb_typeof(p_snapshot->'rows') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_snapshot->'summary') IS DISTINCT FROM 'object'
     OR jsonb_array_length(p_snapshot->'rows') > 15000 THEN
    RAISE EXCEPTION 'Dati chiusura mancanti o non validi';
  END IF;

  SELECT id, pv_id INTO v_header FROM public.inventories_headers
  WHERE id = p_header_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Inventario non trovato'; END IF;
  IF EXISTS (SELECT 1 FROM public.inventory_closures WHERE inventory_header_id = p_header_id) THEN
    RAISE EXCEPTION 'Inventario gia chiuso';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.inventory_recount_requests
    WHERE inventory_header_id = p_header_id AND status IN ('pending', 'in_progress')
  ) THEN RAISE EXCEPTION 'Richieste di riconta aperte: impossibile chiudere'; END IF;

  SELECT coalesce(array_agg(c.id ORDER BY c.checked_at, c.id), ARRAY[]::uuid[])
  INTO v_actual_check_ids
  FROM public.stock_history_checks c
  WHERE c.inventory_header_id = p_header_id AND c.pv_id = v_header.pv_id;

  IF p_expected_check_ids IS DISTINCT FROM v_actual_check_ids THEN
    RAISE EXCEPTION 'Lo storico e cambiato: ricalcolare anteprima e riprovare';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.stock_history_checks c
    WHERE c.id = (p_snapshot->'baseline'->>'check_id')::uuid
      AND c.inventory_header_id = p_header_id AND c.upload_id IS NOT NULL
  ) THEN RAISE EXCEPTION 'Confronto TeamSystem mancante o cambiato'; END IF;

  INSERT INTO public.inventory_closures (inventory_header_id, pv_id, closed_by_username, snapshot)
  VALUES (p_header_id, v_header.pv_id, btrim(p_username), p_snapshot)
  RETURNING closed_at INTO v_closed_at;

  RETURN jsonb_build_object('inventory_header_id', p_header_id,
    'closed_at', v_closed_at, 'closed_by_username', btrim(p_username));
END;
$$;
REVOKE ALL ON FUNCTION public.close_inventory_snapshot(uuid,text,jsonb,uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.close_inventory_snapshot(uuid,text,jsonb,uuid[]) TO service_role;
