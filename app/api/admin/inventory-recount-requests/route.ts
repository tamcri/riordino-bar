import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const isUuid = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);

export async function POST(req: Request) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);
  if (!session || session.role !== "admin") {
    return NextResponse.json({ ok: false, error: "Solo l'Admin può richiedere ricontate" }, { status: 403 });
  }

  const body = await req.json().catch(() => null);
  const checkId = body?.check_id;
  const inputIds = body?.item_ids;
  if (!isUuid(checkId) || !Array.isArray(inputIds) || inputIds.length < 1 || inputIds.length > 200 || !inputIds.every(isUuid)) {
    return NextResponse.json({ ok: false, error: "Dati non validi: seleziona da 1 a 200 articoli" }, { status: 400 });
  }
  const itemIds = [...new Set(inputIds as string[])];

  try {
    const access = await resolvePvAccess(session);
    if (access.profile !== "standard") {
      return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
    }

    // La richiesta nasce sempre da un controllo collegato a un caricamento
    // TeamSystem: non da un inventario iniziale né da una precedente riconta.
    const { data: check, error: checkError } = await supabaseAdmin
      .from("stock_history_checks")
      .select("id, pv_id, inventory_header_id, upload_id, check_type, cancelled_at")
      .eq("id", checkId).maybeSingle();
    if (checkError) throw new Error(checkError.message);
    if (!check?.id || !isUuid(check.inventory_header_id) || !isUuid(check.pv_id) || !isUuid(check.upload_id)) {
      return NextResponse.json({ ok: false, error: "Comparazione non valida o non associata a un inventario" }, { status: 400 });
    }
    if (check.cancelled_at) return NextResponse.json({ok:false,error:"Confronto annullato"},{status:409});
    if (check.check_type === "recount") {
      return NextResponse.json({ ok: false, error: "Seleziona una comparazione, non una riconta" }, { status: 400 });
    }
    await requirePvAccess(access, check.pv_id, "write");
    const { data: newestCompare, error: newestError } = await supabaseAdmin
      .from("stock_history_checks").select("id,checked_at,upload_id")
      .is("cancelled_at",null)
      .eq("inventory_header_id", check.inventory_header_id).not("upload_id", "is", null)
      .order("checked_at", { ascending: false }).limit(1);
    if (newestError) throw new Error(newestError.message);
    if (newestCompare?.[0]?.id !== checkId) return NextResponse.json({ ok: false,
      error: "Seleziona l'ultimo confronto TeamSystem prima di richiedere nuove ricontate" }, { status: 409 });
    const { data: upload, error: uploadError } = await supabaseAdmin
      .from("stock_history_uploads").select("uploaded_at").eq("id", check.upload_id).single();
    if (uploadError) throw new Error(uploadError.message);
    const { data: completed, error: completedError } = await supabaseAdmin
      .from("inventory_recount_requests").select("id,completed_at")
      .eq("inventory_header_id", check.inventory_header_id).eq("status", "completed")
      .order("completed_at", { ascending: false }).limit(1);
    if (completedError) throw new Error(completedError.message);
    if (completed?.length && new Date(String(upload?.uploaded_at)).getTime() <= new Date(String(completed[0].completed_at)).getTime()) {
      return NextResponse.json({ ok: false,
        error: "Dopo l'ultima riconta devi caricare un nuovo TeamSystem prima di richiederne un'altra" }, { status: 409 });
    }
    // Dopo l'approvazione un articolo non torna ricontabile nello stesso inventario.
    const { data: requests, error: historyError } = await supabaseAdmin
      .from("inventory_recount_requests").select("id")
      .eq("inventory_header_id", check.inventory_header_id).eq("status", "completed");
    if (historyError) throw new Error(historyError.message);
    const previousIds = (requests || []).map(r => r.id);
    for (let i=0;i<previousIds.length;i+=100) {
      const { data: approved, error } = await supabaseAdmin.from("inventory_recount_request_items")
        .select("item_id").in("request_id",previousIds.slice(i,i+100))
        .in("item_id",itemIds).not("applied_at","is",null).limit(1);
      if (error) throw new Error(error.message);
      if (approved?.length) return NextResponse.json({ ok:false,
        error:"Uno o più articoli sono già stati approvati in questo inventario" }, { status:409 });
    }

    const { data: header, error: headerError } = await supabaseAdmin
      .from("inventories_headers").select("id, pv_id")
      .eq("id", check.inventory_header_id).maybeSingle();
    if (headerError) throw new Error(headerError.message);
    if (!header || header.pv_id !== check.pv_id) {
      return NextResponse.json({ ok: false, error: "Inventario non trovato o PV non coerente" }, { status: 409 });
    }

    // Controllo server: una testata chiusa non puo' ricevere nuove ricontate.
    // Il trigger PostgreSQL rimane la protezione anti-concorrenza finale.
    const { data: closure, error: closureError } = await supabaseAdmin
      .from("inventory_closures")
      .select("inventory_header_id")
      .eq("inventory_header_id", check.inventory_header_id)
      .maybeSingle();
    if (closureError) throw new Error(closureError.message);
    if (closure) {
      return NextResponse.json({ ok: false, error: "Inventario chiuso definitivamente: non e' possibile richiedere nuove ricontate" }, { status: 409 });
    }

    // Verifica contro il database: un client non può aggiungere articoli
    // estranei alla comparazione cliccata.
    const { data: checkedRows, error: rowError } = await supabaseAdmin
      .from("stock_history_check_rows")
      .select("item_id").eq("check_id", checkId).in("item_id", itemIds);
    if (rowError) throw new Error(rowError.message);
    const allowed = new Set((checkedRows || []).map((r) => String(r.item_id || "")));
    if (allowed.size !== itemIds.length || itemIds.some((id) => !allowed.has(id))) {
      return NextResponse.json({ ok: false, error: "Uno o più articoli non appartengono alla comparazione" }, { status: 400 });
    }

    const { data: openRequests, error: openError } = await supabaseAdmin
      .from("inventory_recount_requests").select("id")
      .eq("inventory_header_id", check.inventory_header_id)
      .in("status", ["pending", "in_progress"]).limit(1);
    if (openError) throw new Error(openError.message);
    if ((openRequests || []).length) {
      return NextResponse.json({ ok: false, error: "Esiste già una richiesta di riconta aperta per questo inventario" }, { status: 409 });
    }

    const { data: created, error: createError } = await supabaseAdmin
      .from("inventory_recount_requests")
      .insert({
        pv_id: check.pv_id,
        inventory_header_id: check.inventory_header_id,
        requested_by_username: session.username,
        status: "pending",
      })
      .select("id").single();
    if (createError || !created?.id) {
      const duplicate = createError?.code === "23505";
      const closed = /chius|chius[oae]|closed|non consentit/i.test(createError?.message ?? "");
      return NextResponse.json({ ok: false,
        error: closed ? "Inventario chiuso definitivamente: nuove ricontate non consentite" : duplicate ? "Esiste già una richiesta aperta per questo inventario" : createError?.message || "Creazione richiesta fallita"
      }, { status: duplicate || closed ? 409 : 500 });
    }

    const requestId = String(created.id);
    const { error: itemsError } = await supabaseAdmin
      .from("inventory_recount_request_items")
      .insert(itemIds.map((item_id) => ({ request_id: requestId, item_id })));

    if (itemsError) {
      // Compensazione: non lasciare richieste vuote visibili al PV.
      const { error: cleanupError } = await supabaseAdmin
        .from("inventory_recount_requests").delete().eq("id", requestId);
      if (cleanupError) console.error("[inventory-recount-requests] cleanup failed", requestId, cleanupError);
      return NextResponse.json({ ok: false, error: `Articoli non salvati: ${itemsError.message}${cleanupError ? "; necessario controllo della richiesta nel database" : ""}` }, { status: 500 });
    }

    return NextResponse.json({ ok: true, request_id: requestId, items_count: itemIds.length }, { status: 201 });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "Errore creazione riconta";
    return NextResponse.json({ ok: false, error: message }, { status: message === "FORBIDDEN" ? 403 : message === "UNAUTHORIZED" ? 401 : 500 });
  }
}
