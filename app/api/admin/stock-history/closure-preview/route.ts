import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const finite = (v: unknown): number | null => v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v);
const stamp = (v: unknown) => new Date(String(v || "")).getTime() || 0;

async function allRows(table: "stock_history_check_rows", checkId: string) {
  const result: Record<string, any>[] = [];
  for (let offset = 0; offset < 15000; offset += 500) {
    const { data, error } = await supabaseAdmin.from(table).select("*").eq("check_id", checkId).order("row_number", { ascending: true }).range(offset, offset + 499);
    if (error) throw new Error(error.message);
    const batch = (data || []) as Record<string, any>[];
    result.push(...batch);
    if (batch.length < 500) return result;
  }
  throw new Error("Il confronto supera 15.000 righe: anteprima bloccata per evitare un report parziale.");
}

export async function GET(req: Request) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);
  if (!session || session.role !== "admin") return NextResponse.json({ ok: false, error: "Non autorizzato" }, { status: 401 });
  try {
    const access = await resolvePvAccess(session);
    if (access.profile !== "standard") return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
    const headerId = new URL(req.url).searchParams.get("inventory_header_id") || "";
    if (!isUuid(headerId)) return NextResponse.json({ ok: false, error: "Inventario non valido" }, { status: 400 });
    const { data: header, error: hError } = await supabaseAdmin.from("inventories_headers")
      .select("id,pv_id,label,inventory_date,operatore").eq("id", headerId).maybeSingle();
    if (hError) throw new Error(hError.message);
    if (!header) return NextResponse.json({ ok: false, error: "Inventario non trovato" }, { status: 404 });
    await requirePvAccess(access, String(header.pv_id), "read");
    // Per un inventario chiuso la fotografia e' definitiva: nessun ricalcolo sul DB corrente.
    const { data: closure, error: closureError } = await supabaseAdmin
      .from("inventory_closures")
      .select("snapshot,closed_by_username,closed_at")
      .eq("inventory_header_id", headerId).maybeSingle();
    if (closureError) throw new Error(closureError.message);
    if (closure) {
      const snap = closure.snapshot as Record<string, unknown>;
      return NextResponse.json({ ...snap, ok: true, available: true, closed: true,
        closure: { closed_by_username: closure.closed_by_username, closed_at: closure.closed_at } });
    }

    const { data: checks, error: cError } = await supabaseAdmin.from("stock_history_checks")
      .select("id,upload_id,check_type,checked_at,cancelled_at")
      .eq("inventory_header_id", headerId).eq("pv_id", header.pv_id).order("checked_at", { ascending: true }).limit(1000);
    if (cError) throw new Error(cError.message);
    if ((checks || []).length === 1000) throw new Error("Troppi controlli per una singola anteprima: restringere il volume dello storico.");
    const sorted = [...(checks || [])].sort((a: any, b: any) =>
      stamp(a.checked_at) - stamp(b.checked_at) || String(a.id).localeCompare(String(b.id)));
    const compares = sorted.filter((c: any) => !c.cancelled_at && !!c.upload_id && c.check_type !== "recount");
    if (!compares.length) return NextResponse.json({ ok: true, available: false, reason: "Non esiste un confronto TeamSystem salvato per questo inventario." });
    const baseline = compares[compares.length - 1];
    const baselineStamp = stamp((baseline as any).checked_at);
    const laterRecounts = sorted.filter((c: any) => !c.cancelled_at && c.check_type === "recount" && stamp(c.checked_at) >= baselineStamp);
    const baseRows = await allRows("stock_history_check_rows", String(baseline.id));

    const byKey = new Map<string, any>();
    for (const row of baseRows) {
      const key = String(row.item_id || "") || `code:${String(row.item_code || "").toUpperCase()}`;
      if (!key || key === "code:") continue;
      byKey.set(key, {
        item_id: row.item_id || null, code: row.item_code || "", description: row.description || "",
        um: row.um || "PZ", gestionale: finite(row.qty_gestionale),
        fisico: row.was_counted === true ? finite(row.qty_inventory) : null,
        counted: row.was_counted === true,
        price: finite(row.prezzo_vendita_eur), recounted: false,
      });
    }
    for (const recount of laterRecounts) {
      const rows = await allRows("stock_history_check_rows", String(recount.id));
      for (const row of rows) {
        const key = String(row.item_id || "") || `code:${String(row.item_code || "").toUpperCase()}`;
        let entry = byKey.get(key);
        if (!entry && row.item_code) entry = [...byKey.values()].find((x) => x.code === row.item_code);
        if (!entry) continue; // Le ricontate fuori dal perimetro del confronto non vengono attribuite arbitrariamente.
        const um = String(entry.um || "PZ").trim().toUpperCase();
        const physical = um === "PZ" ? finite(row.new_qty) : um === "KG" ? null : finite(row.new_qty_ml);
        entry.fisico = physical;
        entry.counted = physical !== null;
        entry.recounted = true;
      }
    }
    const { data: openRequests, error: rError } = await supabaseAdmin.from("inventory_recount_requests")
      .select("id").eq("inventory_header_id", headerId).in("status", ["pending", "in_progress"]).limit(1);
    if (rError) throw new Error(rError.message);
    const { data: completedRequests, error: doneError } = await supabaseAdmin
      .from("inventory_recount_requests").select("id,completed_at")
      .eq("inventory_header_id", headerId).eq("status", "completed")
      .order("completed_at", { ascending: false }).limit(2000);
    if (doneError) throw new Error(doneError.message);
    const reqIds = (completedRequests || []).map(r => r.id);
    let pendingApproval = 0;
    for (let i=0;i<reqIds.length;i+=100) {
      const { count, error } = await supabaseAdmin.from("inventory_recount_request_items")
        .select("id",{count:"exact",head:true})
        .in("request_id", reqIds.slice(i,i+100)).is("applied_at",null);
      if (error) throw new Error(error.message);
      pendingApproval += count ?? 0;
    }
    const { data: baselineUpload, error: uploadError } = await supabaseAdmin
      .from("stock_history_uploads").select("uploaded_at")
      .eq("id", baseline.upload_id).single();
    if (uploadError) throw new Error(uploadError.message);
    const lastCompleted = completedRequests?.[0]?.completed_at ?? null;
    const comparisonRequired = pendingApproval > 0 && (!lastCompleted ||
      stamp(baselineUpload?.uploaded_at) <= stamp(lastCompleted));

    // Storico append-only: ogni modifica ha una nuova revisione. Applichiamo
    // soltanto la piu' recente rettifica di ciascun articolo, legata al baseline corrente.
    const adjustments: Record<string, any>[] = [];
    for (let offset=0;offset<15000;offset+=500) {
      const {data,error} = await supabaseAdmin.from("inventory_quantity_adjustments")
        .select("id,baseline_check_id,item_id,previous_teamsystem_qty,teamsystem_qty,reason,changed_by_username,changed_at")
        .eq("inventory_header_id",headerId).order("id",{ascending:false}).range(offset,offset+499);
      if (error) throw new Error(error.message);
      const batch = (data || []) as Record<string,any>[];
      adjustments.push(...batch);
      if (batch.length < 500) break;
      if (offset >= 14500) throw new Error("Troppe rettifiche: anteprima bloccata per evitare dati parziali");
    }
    const adjustmentsRevision = adjustments.length ? Number(adjustments[0].id) : 0;
    const latestAdjustments = new Map<string, Record<string,any>>();
    for (const adj of adjustments) {
      if (String(adj.baseline_check_id) !== String(baseline.id)) continue;
      const k = String(adj.item_id);
      if (!latestAdjustments.has(k)) latestAdjustments.set(k,adj);
    }
    for (const entry of byKey.values()) {
      const adj = latestAdjustments.get(String(entry.item_id || ""));
      if (!adj) continue;
      entry.original_gestionale = entry.gestionale;
      entry.gestionale = finite(adj.teamsystem_qty);
      entry.adjustment = {
        id: Number(adj.id), reason:adj.reason,
        changed_by_username:adj.changed_by_username, changed_at:adj.changed_at,
      };
    }
    const previousBaselineCorrections = adjustments.filter(a => String(a.baseline_check_id) !== String(baseline.id)).length;

    const rows = [...byKey.values()].map((r) => {
      const um = String(r.um || "PZ").trim().toUpperCase();
      const comparable = um === "PZ" && r.counted && r.fisico !== null && r.gestionale !== null;
      const difference = comparable ? r.fisico - r.gestionale : null;
      const value = difference !== null && r.price !== null && r.price >= 0 ? Math.round(difference * r.price * 100) / 100 : null;
      return { ...r, difference, value, price: r.price, comparable, um };
    }).sort((a, b) => String(a.code).localeCompare(String(b.code), "it"));
    const valued = rows.filter(r => r.value !== null);
    const shortage = valued.reduce((s, r) => s + (r.value < 0 ? -r.value : 0), 0);
    const surplus = valued.reduce((s, r) => s + (r.value > 0 ? r.value : 0), 0);
    const { data: pv } = await supabaseAdmin.from("pvs").select("code,name").eq("id", header.pv_id).maybeSingle();
    return NextResponse.json({
      ok: true, available: true, closed: false,
      check_ids: sorted.map((c: any) => c.id),
      adjustments_revision: adjustmentsRevision,
      header: { id: header.id, label: header.label, date: header.inventory_date, operatore: header.operatore, pv: pv ? `${pv.code} - ${pv.name}` : "PV" },
      baseline: { check_id: baseline.id, timestamp: (baseline as any).checked_at },
      warnings: ["Anteprima provvisoria: usa l'ultimo confronto TeamSystem salvato e le ricontate successive. Le rettifiche sono applicate solo al confronto attivo.", "Per KG, ML e altre unita non PZ il confronto economico resta sospeso fino alla verifica della conversione.", ...(previousBaselineCorrections ? [`Esistono ${previousBaselineCorrections} rettifiche su precedenti confronti TeamSystem, NON applicate a quello attuale.`] : [])],
      summary: { total: rows.length, not_counted: rows.filter(r => !r.counted).length, not_comparable: rows.filter(r => !r.comparable).length, unpriced: rows.filter(r => r.difference !== null && r.difference !== 0 && r.value === null).length, recounts: laterRecounts.length, open_requests: (openRequests || []).length, pending_approval: pendingApproval, comparison_required: comparisonRequired, shortage: Math.round(shortage * 100) / 100, surplus: Math.round(surplus * 100) / 100, net: Math.round((surplus - shortage) * 100) / 100 },
      rows,
    });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "Errore anteprima";
    return NextResponse.json({ ok: false, error: message }, { status: /FORBIDDEN|UNAUTHORIZED/.test(message) ? 403 : 500 });
  }
}
