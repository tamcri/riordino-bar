// app/api/pv/ricontate/route.ts
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);
  if (!session || session.role !== "punto_vendita") {
    return NextResponse.json({ ok: false, error: "Non autorizzato" }, { status: 401 });
  }

  try {
    const access = await resolvePvAccess(session);
    if (access.profile !== "standard" || !access.assignedPvId) {
      return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
    }
    const pvId = access.assignedPvId;
    await requirePvAccess(access, pvId, "read");

    const { data: requests, error: reqError } = await supabaseAdmin
      .from("inventory_recount_requests")
      .select("id, inventory_header_id, requested_at, requested_by_username, status, note")
      .eq("pv_id", pvId)
      .in("status", ["pending", "in_progress"])
      .order("requested_at", { ascending: false })
      .limit(50);
    if (reqError) throw new Error(reqError.message);
    if (!requests?.length) return NextResponse.json({ ok: true, requests: [] });

    const requestIds = requests.map((r) => r.id);
    const headerIds = [...new Set(requests.map((r) => r.inventory_header_id))];
    const { data: headers, error: headerError } = await supabaseAdmin
      .from("inventories_headers")
      .select("id, pv_id, inventory_date, label, category_id, subcategory_id")
      .in("id", headerIds);
    if (headerError) throw new Error(headerError.message);
    const requestItems: { id: string; request_id: string; item_id: string }[] = [];
    for (let from = 0; from < 10000; from += 500) {
      const { data, error } = await supabaseAdmin
        .from("inventory_recount_request_items")
        .select("id, request_id, item_id")
        .in("request_id", requestIds)
        .order("id", { ascending: true })
        .range(from, from + 499);
      if (error) throw new Error(error.message);
      requestItems.push(...(data || []));
      if ((data || []).length < 500) break;
    }
    if (requestItems.length >= 10000) throw new Error("Troppe righe di riconta, riduci le richieste aperte");
    const hMap = new Map((headers || []).map((h) => [h.id, h]));
    const itemIds = [...new Set((requestItems || []).map((r) => r.item_id))];
    const { data: catalog, error: catalogError } = itemIds.length
      ? await supabaseAdmin.from("items")
          .select("id, code, description, um, peso_kg, volume_ml_per_unit")
          .in("id", itemIds)
      : { data: [], error: null };
    if (catalogError) throw new Error(catalogError.message);
    const cMap = new Map((catalog || []).map((r) => [r.id, r]));

    const rows = requests.map((r) => {
      const h = hMap.get(r.inventory_header_id);
      if (!h || h.pv_id !== pvId) throw new Error("Inventario della richiesta non coerente con il PV");
      const articles = (requestItems || []).filter((i) => i.request_id === r.id).map((i) => {
        const article = cMap.get(i.item_id);
        if (!article) throw new Error("Articolo della richiesta non trovato");
        return {
          id: i.id,
          item_id: i.item_id,
          code: article.code,
          description: article.description,
          um: article.um,
          peso_kg: article.peso_kg,
          volume_ml_per_unit: article.volume_ml_per_unit,
        };
      });
      return {
        id: r.id,
        status: r.status,
        requested_at: r.requested_at,
        requested_by_username: r.requested_by_username,
        note: r.note,
        inventory_date: h.inventory_date,
        inventory_label: h.label,
        articles,
      };
    });
    return NextResponse.json({ ok: true, requests: rows });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "Errore caricamento ricontate";
    const status = message === "FORBIDDEN" ? 403 : message === "UNAUTHORIZED" ? 401 : 500;
    return NextResponse.json({ ok: false, error: message }, { status });
  }
}
