-- Rettifiche SOLO TeamSystem nel report di chiusura. Append-only e legate a uno specifico confronto.
-- Non modifica mai le righe originali del PV ne' i caricamenti TeamSystem.
CREATE TABLE IF NOT EXISTS public.inventory_quantity_adjustments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  inventory_header_id uuid NOT NULL REFERENCES public.inventories_headers(id) ON DELETE RESTRICT,
  baseline_check_id uuid NOT NULL REFERENCES public.stock_history_checks(id) ON DELETE RESTRICT,
  item_id uuid NOT NULL,
  previous_teamsystem_qty numeric(18,3) NOT NULL CHECK (previous_teamsystem_qty >= 0),
  teamsystem_qty numeric(18,3) NOT NULL CHECK (teamsystem_qty >= 0),
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 8 AND 1000),
  changed_by_username text NOT NULL CHECK (length(btrim(changed_by_username)) > 0),
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inventory_quantity_adjustments_history
ON public.inventory_quantity_adjustments(inventory_header_id,id DESC);
CREATE INDEX IF NOT EXISTS idx_inventory_quantity_adjustments_item
ON public.inventory_quantity_adjustments(inventory_header_id,baseline_check_id,item_id,id DESC);

ALTER TABLE public.inventory_quantity_adjustments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.inventory_quantity_adjustments FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.inventory_quantity_adjustments TO service_role;

CREATE OR REPLACE FUNCTION public.prevent_inventory_adjustment_edit()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION 'Storico rettifiche immutabile';
END; $$;
REVOKE ALL ON FUNCTION public.prevent_inventory_adjustment_edit() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_immutable_inventory_adjustments ON public.inventory_quantity_adjustments;
CREATE TRIGGER trg_immutable_inventory_adjustments
BEFORE UPDATE OR DELETE ON public.inventory_quantity_adjustments
FOR EACH ROW EXECUTE FUNCTION public.prevent_inventory_adjustment_edit();

CREATE OR REPLACE FUNCTION public.save_inventory_quantity_adjustment(
  p_header_id uuid, p_baseline_check_id uuid, p_item_id uuid,
  p_teamsystem_qty numeric,
  p_reason text, p_username text, p_expected_revision bigint
)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_pv_id uuid;
  v_active_baseline uuid;
  v_revision bigint;
  v_new_revision bigint;
  v_previous_qty numeric;
BEGIN
  IF p_header_id IS NULL OR p_baseline_check_id IS NULL OR p_item_id IS NULL
     OR p_teamsystem_qty IS NULL
     OR p_teamsystem_qty < 0
     OR p_teamsystem_qty > 1000000000
     OR p_expected_revision IS NULL OR p_expected_revision < 0
     OR length(btrim(coalesce(p_reason,''))) NOT BETWEEN 8 AND 1000
     OR length(btrim(coalesce(p_username,''))) = 0 THEN
    RAISE EXCEPTION 'Dati rettifica mancanti o non validi';
  END IF;

  -- Lock identico alla chiusura: impossibile rettificare dopo che la chiusura ha preso il lock.
  SELECT pv_id INTO v_pv_id FROM public.inventories_headers
  WHERE id = p_header_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Inventario inesistente'; END IF;
  IF EXISTS (SELECT 1 FROM public.inventory_closures WHERE inventory_header_id = p_header_id) THEN
    RAISE EXCEPTION 'Inventario gia chiuso: rettifica non consentita';
  END IF;
  IF EXISTS (SELECT 1 FROM public.inventory_recount_requests
    WHERE inventory_header_id = p_header_id AND status IN ('pending','in_progress')) THEN
    RAISE EXCEPTION 'Richiesta di riconta aperta: attendere la conclusione';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.inventory_recount_request_items i
    JOIN public.inventory_recount_requests r ON r.id=i.request_id
    WHERE r.inventory_header_id=p_header_id AND r.status='completed' AND i.applied_at IS NULL
  ) THEN RAISE EXCEPTION 'Riconta da approvare prima delle rettifiche'; END IF;

  SELECT c.id INTO v_active_baseline
  FROM public.stock_history_checks c
  WHERE c.inventory_header_id=p_header_id AND c.pv_id=v_pv_id
    AND c.upload_id IS NOT NULL AND c.check_type IS DISTINCT FROM 'recount'
    AND c.cancelled_at IS NULL
  ORDER BY c.checked_at DESC,c.id DESC LIMIT 1;
  IF v_active_baseline IS NULL OR v_active_baseline <> p_baseline_check_id THEN
    RAISE EXCEPTION 'Il confronto TeamSystem e cambiato: ricarica anteprima';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.stock_history_check_rows r
      WHERE r.check_id=p_baseline_check_id AND r.item_id=p_item_id
      AND upper(coalesce(r.um,'PZ'))='PZ') THEN
    RAISE EXCEPTION 'Articolo assente dal confronto o unita non rettificabile';
  END IF;

  SELECT coalesce(max(id),0) INTO v_revision
  FROM public.inventory_quantity_adjustments WHERE inventory_header_id=p_header_id;
  IF v_revision <> p_expected_revision THEN
    RAISE EXCEPTION 'Le rettifiche sono cambiate: ricarica anteprima';
  END IF;
  -- Trova la quantita attualmente effettiva: ultima rettifica per questo confronto,
  -- altrimenti il valore TeamSystem originale della riga.
  SELECT a.teamsystem_qty INTO v_previous_qty
  FROM public.inventory_quantity_adjustments a
  WHERE a.inventory_header_id=p_header_id AND a.baseline_check_id=p_baseline_check_id AND a.item_id=p_item_id
  ORDER BY a.id DESC LIMIT 1;
  IF v_previous_qty IS NULL THEN
    SELECT r.qty_gestionale INTO v_previous_qty
    FROM public.stock_history_check_rows r
    WHERE r.check_id=p_baseline_check_id AND r.item_id=p_item_id
    ORDER BY r.row_number LIMIT 1;
  END IF;
  IF v_previous_qty IS NULL THEN RAISE EXCEPTION 'Quantita TeamSystem originale non disponibile'; END IF;
  IF v_previous_qty = p_teamsystem_qty THEN RAISE EXCEPTION 'Quantita TeamSystem invariata'; END IF;
  INSERT INTO public.inventory_quantity_adjustments (
    inventory_header_id,baseline_check_id,item_id,previous_teamsystem_qty,teamsystem_qty,reason,changed_by_username
  ) VALUES (
    p_header_id,p_baseline_check_id,p_item_id,v_previous_qty,p_teamsystem_qty,btrim(p_reason),btrim(p_username)
  ) RETURNING id INTO v_new_revision;
  RETURN jsonb_build_object('revision',v_new_revision,'item_id',p_item_id);
END; $$;
REVOKE ALL ON FUNCTION public.save_inventory_quantity_adjustment(uuid,uuid,uuid,numeric,text,text,bigint)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_inventory_quantity_adjustment(uuid,uuid,uuid,numeric,text,text,bigint)
TO service_role;

-- La chiusura deve certificare anche la revisione delle rettifiche, non soltanto l'elenco confronti.
CREATE OR REPLACE FUNCTION public.close_inventory_snapshot(
  p_header_id uuid, p_username text, p_snapshot jsonb, p_expected_check_ids uuid[]
)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_header record;
  v_actual_check_ids uuid[];
  v_closed_at timestamptz;
  v_actual_revision bigint;
BEGIN
  IF p_header_id IS NULL OR NULLIF(btrim(p_username), '') IS NULL
     OR p_snapshot IS NULL OR jsonb_typeof(p_snapshot) <> 'object'
     OR (p_snapshot->>'available') IS DISTINCT FROM 'true'
     OR p_snapshot->'header'->>'id' IS DISTINCT FROM p_header_id::text
     OR jsonb_typeof(p_snapshot->'rows') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_snapshot->'summary') IS DISTINCT FROM 'object'
     OR jsonb_array_length(p_snapshot->'rows') > 15000
     OR (p_snapshot->>'adjustments_revision') IS NULL
     OR (p_snapshot->>'adjustments_revision') !~ '^[0-9]+$' THEN
    RAISE EXCEPTION 'Dati chiusura mancanti o non validi';
  END IF;

  SELECT id, pv_id INTO v_header FROM public.inventories_headers
  WHERE id = p_header_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Inventario non trovato'; END IF;
  IF EXISTS (SELECT 1 FROM public.inventory_closures WHERE inventory_header_id = p_header_id) THEN
    RAISE EXCEPTION 'Inventario gia chiuso';
  END IF;
  IF EXISTS (SELECT 1 FROM public.inventory_recount_requests
    WHERE inventory_header_id = p_header_id AND status IN ('pending','in_progress')) THEN
    RAISE EXCEPTION 'Richieste di riconta aperte: impossibile chiudere';
  END IF;
  SELECT coalesce(array_agg(c.id ORDER BY c.checked_at, c.id), ARRAY[]::uuid[])
  INTO v_actual_check_ids FROM public.stock_history_checks c
  WHERE c.inventory_header_id = p_header_id AND c.pv_id = v_header.pv_id;
  IF p_expected_check_ids IS DISTINCT FROM v_actual_check_ids THEN
    RAISE EXCEPTION 'Lo storico e cambiato: ricalcolare anteprima e riprovare';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.stock_history_checks c
    WHERE c.id = (p_snapshot->'baseline'->>'check_id')::uuid
      AND c.inventory_header_id = p_header_id
      AND c.upload_id IS NOT NULL AND c.cancelled_at IS NULL
  ) THEN RAISE EXCEPTION 'Confronto TeamSystem mancante o cambiato'; END IF;

  SELECT coalesce(max(id),0) INTO v_actual_revision
  FROM public.inventory_quantity_adjustments WHERE inventory_header_id=p_header_id;
  IF (p_snapshot->>'adjustments_revision')::bigint IS DISTINCT FROM v_actual_revision THEN
    RAISE EXCEPTION 'Le rettifiche sono cambiate: ricalcolare anteprima e riprovare';
  END IF;
  INSERT INTO public.inventory_closures (inventory_header_id, pv_id, closed_by_username, snapshot)
  VALUES (p_header_id, v_header.pv_id, btrim(p_username), p_snapshot)
  RETURNING closed_at INTO v_closed_at;
  RETURN jsonb_build_object('inventory_header_id', p_header_id,
    'closed_at', v_closed_at, 'closed_by_username', btrim(p_username));
END; $$;
REVOKE ALL ON FUNCTION public.close_inventory_snapshot(uuid,text,jsonb,uuid[])
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.close_inventory_snapshot(uuid,text,jsonb,uuid[]) TO service_role;
