-- Correzione errore PostgreSQL: column reference "qty_gr" is ambiguous.
-- Rieseguire l'intero script in Supabase SQL Editor; nessuna modifica a Next.js.
-- STEP: AGGIORNAMENTO RICONTATE GUIDATE + PV-STOCK
-- Sostituisce la funzione SQL gia' presente; NON eseguire una riconta
-- gia' completata per provare l'aggiornamento: serve una nuova richiesta.
-- Invariata la route Next.js e invariato il componente PV.
-- La riconta e PV-STOCK vengono aggiornati nella stessa transazione.
-- IMPORTANTE: non rigenera snapshot/report Progressivi preesistenti.
-- Se esiste un inventario con data successiva per lo stesso articolo,
-- NON viene sovrascritta la giacenza PV-STOCK con dati piu' vecchi.

-- Eseguire in Supabase SQL Editor PRIMA di usare il pulsante Conferma riconta.
-- La funzione e' invocabile dalla sola service_role via API server Next.js.
-- Una chiamata RPC e' una singola transazione PostgreSQL: qualsiasi errore
-- annulla aggiornamento giacenze, registrazione storico e completamento richiesta.

CREATE OR REPLACE FUNCTION public.confirm_guided_inventory_recount(
  p_request_id uuid,
  p_pv_id uuid,
  p_username text,
  p_operatore text,
  p_rows jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  req record;
  hdr record;
  requested_count integer;
  input_count integer;
  matched_count integer;
  history_id uuid;
  item_record record;
  inv_record record;
  item_input jsonb;
  qty_pz numeric;
  qty_gr numeric;
  qty_ml numeric;
  effective_qty numeric;
  item_unit text;
  row_updated integer;
  counter integer := 0;
  pv_stock_deposit_id uuid;
  pv_stock_qty numeric;
  pv_stock_updated integer := 0;
  pv_stock_skipped_newer integer := 0;
BEGIN
  IF p_pv_id IS NULL OR p_request_id IS NULL OR nullif(btrim(p_username),'') IS NULL
     OR nullif(btrim(p_operatore),'') IS NULL OR length(btrim(p_operatore)) > 80 THEN
    RAISE EXCEPTION 'Parametri riconta non validi';
  END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) = 0
     OR jsonb_array_length(p_rows) > 3000 THEN
    RAISE EXCEPTION 'Righe riconta non valide';
  END IF;

  -- Lock della richiesta: impedisce doppie conferme contemporanee.
  SELECT * INTO req
  FROM public.inventory_recount_requests
  WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Richiesta non trovata'; END IF;
  IF req.pv_id <> p_pv_id THEN RAISE EXCEPTION 'PV non autorizzato'; END IF;
  IF req.status NOT IN ('pending', 'in_progress') THEN
    RAISE EXCEPTION 'Richiesta non aperta o già completata';
  END IF;

  SELECT * INTO hdr FROM public.inventories_headers
  WHERE id = req.inventory_header_id FOR UPDATE;
  IF NOT FOUND OR hdr.pv_id <> p_pv_id THEN
    RAISE EXCEPTION 'Inventario non corrispondente al PV';
  END IF;

  SELECT count(*) INTO requested_count
  FROM public.inventory_recount_request_items WHERE request_id = p_request_id;
  IF requested_count = 0 THEN RAISE EXCEPTION 'Nessun articolo richiesto'; END IF;
  SELECT count(*) INTO input_count FROM jsonb_array_elements(p_rows);
  IF requested_count <> input_count THEN
    RAISE EXCEPTION 'Numero articoli non corrispondente alla richiesta';
  END IF;

  -- Ogni elemento deve avere esattamente un articolo richiesto e tutte le quantita'.
  SELECT count(*) INTO matched_count
  FROM jsonb_array_elements(p_rows) AS r(value)
  JOIN public.inventory_recount_request_items ri
    ON ri.request_id = p_request_id
   AND ri.item_id::text = (r.value->>'item_id')
  WHERE jsonb_typeof(r.value) = 'object'
    AND jsonb_typeof(r.value->'qty') = 'number'
    AND jsonb_typeof(r.value->'qty_gr') = 'number'
    AND jsonb_typeof(r.value->'qty_ml') = 'number';
  IF matched_count <> requested_count THEN
    RAISE EXCEPTION 'Articoli non corrispondenti o quantita mancanti';
  END IF;
  IF EXISTS (
    SELECT 1 FROM (
      SELECT value->>'item_id' AS item_id, count(*) AS n
      FROM jsonb_array_elements(p_rows) GROUP BY value->>'item_id'
    ) t WHERE t.n <> 1
  ) THEN RAISE EXCEPTION 'Articoli duplicati'; END IF;

  -- Individua/crea il deposito PV-STOCK prima di aggiornare gli articoli.
  -- Il lock per PV serializza la creazione del deposito fra ricontate concorrenti.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('recount-pv-stock:' || p_pv_id::text, 0));
  SELECT d.id INTO pv_stock_deposit_id
  FROM public.deposits d
  WHERE d.pv_id = p_pv_id AND d.code = 'PV-STOCK'
  FOR UPDATE;
  IF pv_stock_deposit_id IS NULL THEN
    INSERT INTO public.deposits (pv_id, code, name, is_active)
    VALUES (p_pv_id, 'PV-STOCK', 'Giacenze PV', true)
    RETURNING id INTO pv_stock_deposit_id;
  END IF;

  -- Crea lo storico nella stessa transazione dell'aggiornamento.
  INSERT INTO public.stock_history_checks (
    pv_id, inventory_header_id, category_id, subcategory_id,
    inventory_date, checked_by_username, check_type, scope_type, upload_id
  ) VALUES (
    p_pv_id, hdr.id, hdr.category_id, hdr.subcategory_id,
    hdr.inventory_date, p_username, 'recount', 'partial', null
  ) RETURNING id INTO history_id;

  FOR item_record IN
    SELECT ri.id AS request_item_id, ri.item_id, i.code, i.description,
           i.um, i.peso_kg, i.volume_ml_per_unit
    FROM public.inventory_recount_request_items ri
    JOIN public.items i ON i.id = ri.item_id
    WHERE ri.request_id = p_request_id ORDER BY ri.id
  LOOP
    SELECT value INTO item_input
    FROM jsonb_array_elements(p_rows) AS x(value)
    WHERE x.value->>'item_id' = item_record.item_id::text;
    qty_pz := (item_input->>'qty')::numeric;
    qty_gr := (item_input->>'qty_gr')::numeric;
    qty_ml := (item_input->>'qty_ml')::numeric;

    IF qty_pz IS NULL OR qty_gr IS NULL OR qty_ml IS NULL
       OR qty_pz < 0 OR qty_gr < 0 OR qty_ml < 0
       OR qty_pz > 1000000000 OR qty_gr > 1000000000 OR qty_ml > 1000000000
       OR trunc(qty_pz) <> qty_pz OR trunc(qty_gr) <> qty_gr OR trunc(qty_ml) <> qty_ml THEN
      RAISE EXCEPTION 'Quantita non valide per articolo %', item_record.code;
    END IF;

    item_unit := upper(coalesce(item_record.um, 'PZ'));
    IF coalesce(item_record.volume_ml_per_unit, 0) > 0 OR item_unit IN ('ML','L','LT') THEN
      IF qty_pz <> 0 OR qty_gr <> 0 THEN
        RAISE EXCEPTION 'Per articolo ML specificare solo totale ML: %', item_record.code;
      END IF;
      effective_qty := qty_ml;
    ELSIF item_unit = 'KG' THEN
      IF qty_ml <> 0 THEN RAISE EXCEPTION 'ML non ammessi per articolo KG %', item_record.code; END IF;
      effective_qty := qty_pz * coalesce(item_record.peso_kg, 0) * 1000 + qty_gr;
    ELSE
      IF qty_gr <> 0 OR qty_ml <> 0 THEN
        RAISE EXCEPTION 'Per articolo PZ specificare solo pezzi: %', item_record.code;
      END IF;
      effective_qty := qty_pz;
    END IF;

    -- Se la riga non era presente nell'inventario iniziale, la riconta a zero
    -- deve comunque essere registrata: inseriamo una riga con zero.
    SELECT count(*) INTO row_updated
    FROM public.inventories inv
    WHERE inv.pv_id = p_pv_id AND inv.inventory_date = hdr.inventory_date
      AND inv.item_id = item_record.item_id
      AND inv.rapid_session_id IS NOT DISTINCT FROM hdr.rapid_session_id
      AND inv.category_id IS NOT DISTINCT FROM hdr.category_id
      AND inv.subcategory_id IS NOT DISTINCT FROM hdr.subcategory_id;
    IF row_updated > 1 THEN
      RAISE EXCEPTION 'Inventario contiene righe duplicate per %', item_record.code;
    END IF;

    SELECT inv.qty, inv.qty_gr, inv.qty_ml INTO inv_record
    FROM public.inventories inv
    WHERE inv.pv_id = p_pv_id AND inv.inventory_date = hdr.inventory_date
      AND inv.item_id = item_record.item_id
      AND inv.rapid_session_id IS NOT DISTINCT FROM hdr.rapid_session_id
      AND inv.category_id IS NOT DISTINCT FROM hdr.category_id
      AND inv.subcategory_id IS NOT DISTINCT FROM hdr.subcategory_id
    FOR UPDATE;

    IF row_updated = 1 THEN
      UPDATE public.inventories inv
      SET qty = qty_pz,
          qty_gr = (item_input->>'qty_gr')::numeric,
          qty_ml = (item_input->>'qty_ml')::numeric
      WHERE inv.pv_id = p_pv_id AND inv.inventory_date = hdr.inventory_date
        AND inv.item_id = item_record.item_id
        AND inv.rapid_session_id IS NOT DISTINCT FROM hdr.rapid_session_id
        AND inv.category_id IS NOT DISTINCT FROM hdr.category_id
        AND inv.subcategory_id IS NOT DISTINCT FROM hdr.subcategory_id;
    ELSE
      INSERT INTO public.inventories (
        pv_id, category_id, subcategory_id, rapid_session_id,
        item_id, qty, qty_gr, qty_ml, inventory_date, created_by_username
      ) VALUES (
        p_pv_id, hdr.category_id, hdr.subcategory_id, hdr.rapid_session_id,
        item_record.item_id, qty_pz, qty_gr, qty_ml, hdr.inventory_date, p_username
      );
    END IF;

    counter := counter + 1;
    INSERT INTO public.stock_history_check_rows (
      check_id, row_number, item_id, item_code, description, um,
      was_counted, qty_inventory, qty_gestionale, difference_qty, difference_value_eur,
      old_qty, old_qty_gr, old_qty_ml,
      new_qty, new_qty_gr, new_qty_ml
    ) VALUES (
      history_id, counter, item_record.item_id, item_record.code,
      item_record.description, item_record.um, true, effective_qty,
      null, null, null,
      coalesce(inv_record.qty, 0), coalesce(inv_record.qty_gr, 0), coalesce(inv_record.qty_ml, 0),
      qty_pz, qty_gr, qty_ml
    );

    -- Sincronizzazione PV-STOCK mirata allo stesso articolo, nella stessa
    -- transazione di inventario + storico. Non tocca gli altri articoli.
    -- Un inventario successivo dello stesso articolo ha precedenza su una
    -- riconta riferita a una data piu' vecchia.
    IF EXISTS (
      SELECT 1
      FROM public.inventories newer
      WHERE newer.pv_id = p_pv_id
        AND newer.item_id = item_record.item_id
        AND newer.inventory_date > hdr.inventory_date
    ) THEN
      pv_stock_skipped_newer := pv_stock_skipped_newer + 1;
    ELSE
      -- Stessa conversione usata da syncPvStockFromInventory.ts.
      -- ML: totale ML; KG con peso noto: pezzi in grammi + grammi sfusi;
      -- altri articoli: pezzi. Il valore zero VA scritto, non ignorato.
      IF coalesce(item_record.volume_ml_per_unit, 0) > 0 OR item_unit IN ('ML','L','LT') THEN
        pv_stock_qty := greatest(0, trunc(qty_ml));
      ELSIF item_unit = 'KG' AND coalesce(item_record.peso_kg, 0) > 0 THEN
        pv_stock_qty := greatest(
          0, trunc(qty_pz * round(item_record.peso_kg * 1000) + qty_gr)
        );
      ELSE
        pv_stock_qty := greatest(0, trunc(qty_pz));
      END IF;

      INSERT INTO public.deposit_items (
        deposit_id, item_id, imported_code, note_description, stock_qty, is_active
      ) VALUES (
        pv_stock_deposit_id, item_record.item_id, item_record.code,
        null, pv_stock_qty, true
      )
      ON CONFLICT (deposit_id, item_id)
      DO UPDATE SET
        stock_qty = EXCLUDED.stock_qty,
        imported_code = EXCLUDED.imported_code,
        is_active = true;
      pv_stock_updated := pv_stock_updated + 1;
    END IF;

    UPDATE public.inventory_recount_request_items
    SET qty_counted = qty_pz, qty_gr_counted = qty_gr,
        qty_ml_counted = qty_ml, counted_at = now()
    WHERE id = item_record.request_item_id;
  END LOOP;

  IF counter <> requested_count THEN
    RAISE EXCEPTION 'Uno o piu articoli della richiesta non esistono in anagrafica';
  END IF;

  UPDATE public.inventory_recount_requests
  SET status = 'completed', completed_by_username = p_username,
      operatore = btrim(p_operatore), completed_at = now()
  WHERE id = p_request_id;

  RETURN jsonb_build_object('saved', counter, 'history_id', history_id, 'request_id', p_request_id,
    'pv_stock_updated', pv_stock_updated, 'pv_stock_skipped_newer', pv_stock_skipped_newer);
END;
$$;

-- Impedisce l'invocazione diretta da utenti client; solo server con service_role.
REVOKE ALL ON FUNCTION public.confirm_guided_inventory_recount(uuid,uuid,text,text,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.confirm_guided_inventory_recount(uuid,uuid,text,text,jsonb) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_guided_inventory_recount(uuid,uuid,text,text,jsonb) TO service_role;
