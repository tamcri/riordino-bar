-- NUOVO FLUSSO (eseguire una sola volta, dopo aver preparato i file Next.js).
-- I vecchi conteggi COMPLETED sono gia applicati: vengono marcati legacy.
-- NON reimposta inventari gia chiusi.
-- Il backfill legacy avviene SOLO alla prima installazione: mai sulle nuove ricontate.
DO $$
BEGIN
 IF NOT EXISTS (
   SELECT 1 FROM information_schema.columns
   WHERE table_schema='public' AND table_name='inventory_recount_request_items' AND column_name='applied_at'
 ) THEN
   ALTER TABLE public.inventory_recount_request_items ADD COLUMN applied_at timestamptz;
   ALTER TABLE public.inventory_recount_request_items ADD COLUMN IF NOT EXISTS applied_by_username text;
   UPDATE public.inventory_recount_request_items ri
   SET applied_at=coalesce(ri.counted_at,now()), applied_by_username='legacy-pre-migration' 
   FROM public.inventory_recount_requests rq
   WHERE rq.id=ri.request_id AND rq.status='completed' AND ri.applied_at IS NULL;
 END IF;
END;
$$;
ALTER TABLE public.inventory_recount_request_items
 ADD COLUMN IF NOT EXISTS applied_by_username text,
 ADD COLUMN IF NOT EXISTS applied_check_id uuid REFERENCES public.stock_history_checks(id);
-- Le ricontate legacy sono gia state applicate dalla vecchia funzione SQL.
UPDATE public.inventory_recount_request_items
SET applied_by_username='legacy-pre-migration'
WHERE applied_at IS NOT NULL AND applied_by_username IS NULL;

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

BEGIN
  IF p_pv_id IS NULL OR p_request_id IS NULL OR nullif(btrim(p_username),'') IS NULL
     OR nullif(btrim(p_operatore),'') IS NULL OR length(btrim(p_operatore)) > 80 THEN
    RAISE EXCEPTION 'Parametri riconta non validi';
  END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) = 0
     OR jsonb_array_length(p_rows) > 3000 THEN
    RAISE EXCEPTION 'Righe riconta non valide';
  END IF;

  -- Lock della testata PRIMA della richiesta, come approvazione e chiusura.
  SELECT h.id INTO hdr FROM public.inventories_headers h
  JOIN public.inventory_recount_requests rq ON rq.inventory_header_id=h.id
  WHERE rq.id=p_request_id FOR UPDATE OF h;
  IF NOT FOUND THEN RAISE EXCEPTION 'Inventario non trovato'; END IF;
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

  -- Riconta proposta: NON modificare inventario e PV-STOCK.
  IF EXISTS (SELECT 1 FROM public.inventory_closures WHERE inventory_header_id = hdr.id) THEN
    RAISE EXCEPTION 'Inventario gia chiuso';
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

    -- Il dato resta nella richiesta e nello storico, non nelle giacenze ufficiali.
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

  RETURN jsonb_build_object('saved', counter, 'history_id', history_id, 'request_id', p_request_id, 'pending_approval', true);
END;
$$;

-- Impedisce l'invocazione diretta da utenti client; solo server con service_role.
REVOKE ALL ON FUNCTION public.confirm_guided_inventory_recount(uuid,uuid,text,text,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.confirm_guided_inventory_recount(uuid,uuid,text,text,jsonb) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_guided_inventory_recount(uuid,uuid,text,text,jsonb) TO service_role;

-- Indici di lettura per ricontate da approvare.
CREATE INDEX IF NOT EXISTS idx_recount_pending_lookup ON public.inventory_recount_requests(inventory_header_id,status,completed_at);
CREATE INDEX IF NOT EXISTS idx_recount_items_approval ON public.inventory_recount_request_items(request_id,item_id,applied_at);

-- Impedisce di chiudere una fotografia se ci sono ricontate ricevute non approvate.
CREATE OR REPLACE FUNCTION public.prevent_closure_with_unapproved_recounts()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 IF EXISTS (
   SELECT 1 FROM public.inventory_recount_requests r
   JOIN public.inventory_recount_request_items ri ON ri.request_id=r.id
   WHERE r.inventory_header_id=NEW.inventory_header_id AND r.status='completed'
     AND ri.counted_at IS NOT NULL AND ri.applied_at IS NULL
 ) THEN
   RAISE EXCEPTION 'Ricontate non approvate: approvare dopo un nuovo confronto TeamSystem';
 END IF;
 RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_closure_pending_recounts ON public.inventory_closures;
CREATE TRIGGER trg_closure_pending_recounts BEFORE INSERT ON public.inventory_closures
 FOR EACH ROW EXECUTE FUNCTION public.prevent_closure_with_unapproved_recounts();

-- Evento permanente per la cronologia dell'approvazione.
CREATE TABLE IF NOT EXISTS public.inventory_recount_approvals (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 inventory_header_id uuid NOT NULL REFERENCES public.inventories_headers(id) ON DELETE RESTRICT,
 pv_id uuid NOT NULL REFERENCES public.pvs(id),
 check_id uuid NOT NULL UNIQUE REFERENCES public.stock_history_checks(id),
 approved_at timestamptz NOT NULL DEFAULT now(),
 approved_by_username text NOT NULL,
 items_count integer NOT NULL CHECK (items_count>0)
);
CREATE INDEX IF NOT EXISTS idx_approvals_pv ON public.inventory_recount_approvals(pv_id,approved_at DESC);
ALTER TABLE public.inventory_recount_approvals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.inventory_recount_approvals FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT ON public.inventory_recount_approvals TO service_role;

-- Applica insieme tutte le ULTIME ricontate non ancora approvate di un inventario.
-- L'Admin ha gia visualizzato l'ultimo confronto: il DB ricontrolla tutto sotto lock.
CREATE OR REPLACE FUNCTION public.approve_guided_inventory_recounts(
 p_header_id uuid, p_check_id uuid, p_username text
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE
 hdr record; cmp record; upl record; r record; row_check record; existing record;
 req_count integer; applied_count integer:=0; skipped_newer integer:=0;
 latest_check_id uuid; most_recent_recount timestamptz;
 depot uuid; new_stock numeric; cnt integer; is_ml boolean; item_um text;
BEGIN
 IF p_header_id IS NULL OR p_check_id IS NULL OR nullif(btrim(p_username),'') IS NULL THEN
  RAISE EXCEPTION 'Parametri approvazione non validi';
 END IF;
 SELECT * INTO hdr FROM public.inventories_headers WHERE id=p_header_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Inventario non trovato'; END IF;
 IF EXISTS (SELECT 1 FROM public.inventory_closures WHERE inventory_header_id=p_header_id) THEN
  RAISE EXCEPTION 'Inventario gia chiuso';
 END IF;
 IF EXISTS (SELECT 1 FROM public.inventory_recount_requests WHERE inventory_header_id=p_header_id
            AND status IN ('pending','in_progress')) THEN
  RAISE EXCEPTION 'Richieste di riconta ancora aperte';
 END IF;
 SELECT c.id INTO latest_check_id FROM public.stock_history_checks c
  WHERE c.inventory_header_id=p_header_id AND c.upload_id IS NOT NULL AND c.check_type<>'recount'
  ORDER BY c.checked_at DESC,c.id DESC LIMIT 1;
 IF latest_check_id IS DISTINCT FROM p_check_id THEN
  RAISE EXCEPTION 'Confronto non aggiornato: selezionare l ultimo TeamSystem';
 END IF;
 SELECT c.* INTO cmp FROM public.stock_history_checks c WHERE c.id=p_check_id AND c.pv_id=hdr.pv_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'Confronto non valido'; END IF;
 SELECT * INTO upl FROM public.stock_history_uploads WHERE id=cmp.upload_id
  AND inventory_header_id=p_header_id AND pv_id=hdr.pv_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'Caricamento TeamSystem mancante'; END IF;
 SELECT max(rq.completed_at) INTO most_recent_recount
  FROM public.inventory_recount_requests rq
  JOIN public.inventory_recount_request_items ri ON ri.request_id=rq.id
  WHERE rq.inventory_header_id=p_header_id AND rq.status='completed' AND ri.applied_at IS NULL;
 IF most_recent_recount IS NULL THEN RAISE EXCEPTION 'Nessuna riconta da approvare'; END IF;
 IF upl.uploaded_at <= most_recent_recount OR cmp.checked_at <= most_recent_recount THEN
  RAISE EXCEPTION 'Nuova riconta: caricare di nuovo TeamSystem prima dell approvazione';
 END IF;
 -- Deposito PV-STOCK: non modificare altro che gli articoli approvati.
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('recount-pv-stock:' || hdr.pv_id::text,0));
 SELECT d.id INTO depot FROM public.deposits d WHERE d.pv_id=hdr.pv_id AND d.code='PV-STOCK' FOR UPDATE;
 IF depot IS NULL THEN
  INSERT INTO public.deposits(pv_id,code,name,is_active) VALUES(hdr.pv_id,'PV-STOCK','Giacenze PV',true)
  RETURNING id INTO depot;
 END IF;
 FOR r IN
  SELECT DISTINCT ON (ri.item_id) ri.id AS row_id,ri.item_id,ri.qty_counted AS qty,
   ri.qty_gr_counted AS qty_gr,ri.qty_ml_counted AS qty_ml,ri.counted_at,
   i.code,i.um,i.volume_ml_per_unit,i.peso_kg
  FROM public.inventory_recount_request_items ri
  JOIN public.inventory_recount_requests rq ON rq.id=ri.request_id
  JOIN public.items i ON i.id=ri.item_id
  WHERE rq.inventory_header_id=p_header_id AND rq.status='completed' AND ri.applied_at IS NULL
  ORDER BY ri.item_id,ri.counted_at DESC,ri.id DESC
 LOOP
  is_ml := coalesce(r.volume_ml_per_unit,0)>0 OR upper(coalesce(r.um,'')) IN ('ML','L','LT');
  item_um := upper(coalesce(r.um,'PZ'));
  IF NOT is_ml AND item_um='KG' THEN
   RAISE EXCEPTION 'Articolo % in KG: conversione da verificare prima di approvare',r.code;
  END IF;
  SELECT cr.* INTO row_check FROM public.stock_history_check_rows cr
   WHERE cr.check_id=p_check_id AND cr.item_id=r.item_id;
  IF NOT FOUND OR row_check.was_counted IS DISTINCT FROM true
    OR row_check.qty_inventory IS DISTINCT FROM (CASE WHEN is_ml THEN r.qty_ml ELSE r.qty END) THEN
   RAISE EXCEPTION 'Il confronto TeamSystem non contiene l ultima riconta dell articolo %',r.code;
  END IF;
  SELECT count(*) INTO cnt FROM public.inventories inv
   WHERE inv.pv_id=hdr.pv_id AND inv.inventory_date=hdr.inventory_date AND inv.item_id=r.item_id
     AND inv.rapid_session_id IS NOT DISTINCT FROM hdr.rapid_session_id
     AND inv.category_id IS NOT DISTINCT FROM hdr.category_id
     AND inv.subcategory_id IS NOT DISTINCT FROM hdr.subcategory_id;
  IF cnt>1 THEN RAISE EXCEPTION 'Righe inventario duplicate: %',r.code; END IF;
  IF cnt=1 THEN
   UPDATE public.inventories inv SET qty=r.qty,qty_gr=r.qty_gr,qty_ml=r.qty_ml
   WHERE inv.pv_id=hdr.pv_id AND inv.inventory_date=hdr.inventory_date AND inv.item_id=r.item_id
     AND inv.rapid_session_id IS NOT DISTINCT FROM hdr.rapid_session_id
     AND inv.category_id IS NOT DISTINCT FROM hdr.category_id
     AND inv.subcategory_id IS NOT DISTINCT FROM hdr.subcategory_id;
  ELSE
   INSERT INTO public.inventories(pv_id,category_id,subcategory_id,rapid_session_id,
      item_id,qty,qty_gr,qty_ml,inventory_date,created_by_username)
   VALUES(hdr.pv_id,hdr.category_id,hdr.subcategory_id,hdr.rapid_session_id,
      r.item_id,r.qty,r.qty_gr,r.qty_ml,hdr.inventory_date,btrim(p_username));
  END IF;
  IF EXISTS(SELECT 1 FROM public.inventories newer WHERE newer.pv_id=hdr.pv_id
     AND newer.item_id=r.item_id AND newer.inventory_date>hdr.inventory_date) THEN
    skipped_newer:=skipped_newer+1;
  ELSE
    new_stock := CASE WHEN is_ml THEN greatest(0,trunc(r.qty_ml)) ELSE greatest(0,trunc(r.qty)) END;
    INSERT INTO public.deposit_items(deposit_id,item_id,imported_code,note_description,stock_qty,is_active)
    VALUES(depot,r.item_id,r.code,null,new_stock,true)
    ON CONFLICT(deposit_id,item_id) DO UPDATE SET stock_qty=EXCLUDED.stock_qty,
       imported_code=EXCLUDED.imported_code,is_active=true;
  END IF;
  UPDATE public.inventory_recount_request_items ri
   SET applied_at=now(),applied_by_username=btrim(p_username),applied_check_id=p_check_id
   FROM public.inventory_recount_requests rq
   WHERE rq.id=ri.request_id AND rq.inventory_header_id=p_header_id
     AND rq.status='completed' AND ri.item_id=r.item_id AND ri.applied_at IS NULL;
  applied_count:=applied_count+1;
 END LOOP;
 IF applied_count=0 THEN RAISE EXCEPTION 'Nessun articolo da approvare'; END IF;
 INSERT INTO public.inventory_recount_approvals(inventory_header_id,pv_id,check_id,approved_by_username,items_count)
 VALUES(p_header_id,hdr.pv_id,p_check_id,btrim(p_username),applied_count);
 RETURN jsonb_build_object('approved_items',applied_count,'skipped_pv_stock_newer',skipped_newer,
  'check_id',p_check_id,'inventory_header_id',p_header_id);
END;
$$;
REVOKE ALL ON FUNCTION public.approve_guided_inventory_recounts(uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.approve_guided_inventory_recounts(uuid,uuid,text) TO service_role;
