-- Annullamento logico e tracciato di un confronto Compara. Nessuna cancellazione fisica.
ALTER TABLE public.stock_history_checks
 ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
 ADD COLUMN IF NOT EXISTS cancelled_by_username text,
 ADD COLUMN IF NOT EXISTS cancellation_reason text;
ALTER TABLE public.stock_history_uploads
 ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
 ADD COLUMN IF NOT EXISTS cancelled_by_username text,
 ADD COLUMN IF NOT EXISTS cancellation_reason text;

CREATE OR REPLACE FUNCTION public.cancel_stock_history_compare(
 p_check_id uuid, p_username text, p_reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE c public.stock_history_checks%ROWTYPE;
BEGIN
 IF length(trim(coalesce(p_username,'')))=0 OR length(trim(coalesce(p_reason,''))) < 8
    OR length(p_reason)>1000 THEN RAISE EXCEPTION 'Motivazione obbligatoria (8-1000 caratteri)'; END IF;
 SELECT * INTO c FROM public.stock_history_checks WHERE id=p_check_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'Confronto inesistente'; END IF;
 -- Ordine lock coerente con le RPC di approvazione e chiusura.
 PERFORM 1 FROM public.inventories_headers WHERE id=c.inventory_header_id FOR UPDATE;
 SELECT * INTO c FROM public.stock_history_checks WHERE id=p_check_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Confronto inesistente'; END IF;
 IF c.upload_id IS NULL OR c.check_type='recount' THEN
   RAISE EXCEPTION 'Questo evento non e un confronto Compara'; END IF;
 IF c.cancelled_at IS NOT NULL THEN RAISE EXCEPTION 'Confronto gia annullato'; END IF;
 IF NOT EXISTS (SELECT 1 FROM public.stock_history_uploads u WHERE u.id=c.upload_id AND u.inventory_header_id=c.inventory_header_id AND u.source_type='compara') THEN
   RAISE EXCEPTION 'Caricamento Compara non corrispondente'; END IF;
 IF EXISTS(SELECT 1 FROM public.inventory_closures WHERE inventory_header_id=c.inventory_header_id) THEN
   RAISE EXCEPTION 'Inventario chiuso: annullamento non consentito'; END IF;
 IF EXISTS(SELECT 1 FROM public.inventory_recount_approvals WHERE inventory_header_id=c.inventory_header_id) THEN
   RAISE EXCEPTION 'Sono presenti approvazioni: annullamento non consentito'; END IF;
 IF EXISTS(SELECT 1 FROM public.inventory_recount_requests WHERE inventory_header_id=c.inventory_header_id) THEN
   RAISE EXCEPTION 'Esistono richieste di riconta per questo inventario: annullamento non consentito'; END IF;
 IF EXISTS(SELECT 1 FROM public.stock_history_checks WHERE inventory_header_id=c.inventory_header_id
       AND check_type='recount' AND checked_at > c.checked_at) THEN
   RAISE EXCEPTION 'Esiste una riconta successiva: annullamento non consentito'; END IF;
 UPDATE public.stock_history_checks SET cancelled_at=now(),cancelled_by_username=trim(p_username),
    cancellation_reason=trim(p_reason) WHERE id=p_check_id;
 UPDATE public.stock_history_uploads SET cancelled_at=now(),cancelled_by_username=trim(p_username),
    cancellation_reason=trim(p_reason)
 WHERE id=c.upload_id AND inventory_header_id=c.inventory_header_id AND source_type='compara';
END; $$;
REVOKE ALL ON FUNCTION public.cancel_stock_history_compare(uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_stock_history_compare(uuid,text,text) TO service_role;
