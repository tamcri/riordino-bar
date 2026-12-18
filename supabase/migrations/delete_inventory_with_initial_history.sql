-- Eseguire PRIMA di usare la route.ts aggiornata.
-- Cancella soltanto inventari privi di operazioni amministrative / TeamSystem.
-- Le operazioni sono atomiche: un errore comporta rollback completo.
CREATE OR REPLACE FUNCTION public.delete_inventory_with_initial_history(
  p_header_id uuid,
  p_expected_pv_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_header public.inventories_headers%ROWTYPE;
  v_checks integer;
  v_check_rows integer;
  v_inv_rows integer;
  v_header_rows integer;
BEGIN
  IF p_header_id IS NULL OR p_expected_pv_id IS NULL THEN
    RAISE EXCEPTION 'DELETE_BLOCKED: identificativi obbligatori';
  END IF;

  SELECT * INTO v_header
  FROM public.inventories_headers
  WHERE id = p_header_id AND pv_id = p_expected_pv_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DELETE_NOT_FOUND: inventario inesistente o PV diverso';
  END IF;

  -- Non rimuovere inventari gia' coinvolti in processi amministrativi.
  IF EXISTS (SELECT 1 FROM public.inventory_closures WHERE inventory_header_id=p_header_id)
    OR EXISTS (SELECT 1 FROM public.inventory_recount_requests WHERE inventory_header_id=p_header_id)
    OR EXISTS (SELECT 1 FROM public.inventory_recount_approvals WHERE inventory_header_id=p_header_id)
    OR EXISTS (SELECT 1 FROM public.inventory_recount_events WHERE inventory_header_id=p_header_id)
    OR EXISTS (SELECT 1 FROM public.stock_history_uploads WHERE inventory_header_id=p_header_id)
    OR EXISTS (SELECT 1 FROM public.inventory_progressivi_rows WHERE inventory_header_id=p_header_id)
    OR EXISTS (SELECT 1 FROM public.progressivi_report_headers WHERE current_header_id=p_header_id OR previous_header_id=p_header_id)
    OR EXISTS (SELECT 1 FROM public.progressivi_report_rows WHERE recount_source_header_id=p_header_id)
  THEN
    RAISE EXCEPTION 'DELETE_BLOCKED: inventario con confronti, riconte, chiusure, upload o report collegati';
  END IF;

  -- Accettiamo SOLO eventi iniziali, senza upload TeamSystem.
  IF EXISTS (
    SELECT 1 FROM public.stock_history_checks
    WHERE inventory_header_id=p_header_id
      AND (check_type IS DISTINCT FROM 'initial' OR upload_id IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'DELETE_BLOCKED: eventi dello storico diversi dal conteggio iniziale';
  END IF;

  -- Non eliminare eventi referenziati da richieste di riconta.
  IF EXISTS (
    SELECT 1
    FROM public.inventory_recount_request_items ri
    JOIN public.stock_history_checks c ON c.id=ri.applied_check_id
    WHERE c.inventory_header_id=p_header_id
  ) THEN
    RAISE EXCEPTION 'DELETE_BLOCKED: eventi referenziati da altre operazioni';
  END IF;

  DELETE FROM public.stock_history_check_rows r
  USING public.stock_history_checks c
  WHERE r.check_id=c.id AND c.inventory_header_id=p_header_id;
  GET DIAGNOSTICS v_check_rows = ROW_COUNT;

  DELETE FROM public.stock_history_checks
  WHERE inventory_header_id=p_header_id;
  GET DIAGNOSTICS v_checks = ROW_COUNT;

  -- Stessi criteri della route precedente: PV, data, categoria,
  -- sottocategoria e sessione rapida identificano le righe inventario.
  DELETE FROM public.inventories i
  WHERE i.pv_id=v_header.pv_id
    AND i.inventory_date=v_header.inventory_date
    AND i.category_id IS NOT DISTINCT FROM v_header.category_id
    AND i.subcategory_id IS NOT DISTINCT FROM v_header.subcategory_id
    AND i.rapid_session_id IS NOT DISTINCT FROM v_header.rapid_session_id;
  GET DIAGNOSTICS v_inv_rows = ROW_COUNT;

  DELETE FROM public.inventories_headers WHERE id=p_header_id;
  GET DIAGNOSTICS v_header_rows = ROW_COUNT;
  IF v_header_rows <> 1 THEN
    RAISE EXCEPTION 'DELETE_BLOCKED: intestazione non eliminata';
  END IF;

  RETURN jsonb_build_object(
    'inventories', v_inv_rows,
    'inventories_headers', v_header_rows,
    'stock_history_checks', v_checks,
    'stock_history_check_rows', v_check_rows
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_inventory_with_initial_history(uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.delete_inventory_with_initial_history(uuid,uuid) FROM anon;
REVOKE ALL ON FUNCTION public.delete_inventory_with_initial_history(uuid,uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.delete_inventory_with_initial_history(uuid,uuid) TO service_role;
