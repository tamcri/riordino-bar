import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { GET as getPreview } from "../closure-preview/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const isUuid = (v: unknown): v is string => typeof v === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const qty = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1_000_000_000 &&
  Math.round(v * 1000) / 1000 === v;

export async function POST(req: Request) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);
  if (!session || session.role !== "admin")
    return NextResponse.json({ ok: false, error: "Non autorizzato" }, { status: 401 });
  try {
    const access = await resolvePvAccess(session);
    if (access.profile !== "standard")
      return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
    const body = await req.json().catch(() => null);
    const headerId = body?.inventory_header_id;
    const itemId = body?.item_id;
    const teamsystem = body?.teamsystem_qty;
    const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
    const revision = body?.expected_revision;
    if (!isUuid(headerId) || !isUuid(itemId) || !qty(teamsystem) ||
      reason.length < 8 || reason.length > 1000 || !Number.isSafeInteger(revision) || revision < 0)
      return NextResponse.json({ ok: false, error: "Dati rettifica non validi: verifica quantita' e motivazione (8-1000 caratteri)." }, { status: 400 });

    const { data: header, error: headError } = await supabaseAdmin.from("inventories_headers")
      .select("id,pv_id").eq("id",headerId).maybeSingle();
    if (headError) throw new Error(headError.message);
    if (!header) return NextResponse.json({ ok: false, error: "Inventario inesistente" }, { status: 404 });
    await requirePvAccess(access, String(header.pv_id), "write");

    // Il baseline viene determinato dal server, non da parametri modificabili dal browser.
    const previewUrl = new URL("/api/admin/stock-history/closure-preview", req.url);
    previewUrl.searchParams.set("inventory_header_id",headerId);
    const previewResponse = await getPreview(new Request(previewUrl.toString(), { headers: req.headers }));
    if (!previewResponse.ok) return previewResponse;
    const preview = await previewResponse.json();
    if (!preview?.ok || !preview.available || preview.closed)
      return NextResponse.json({ ok: false, error: "Inventario chiuso o confronto non disponibile" }, { status: 409 });
    if ((preview.summary?.open_requests ?? 0) > 0 || (preview.summary?.pending_approval ?? 0) > 0)
      return NextResponse.json({ ok: false, error: "Completa le ricontate e le approvazioni prima di rettificare" }, { status: 409 });
    const row = Array.isArray(preview.rows) ? preview.rows.find((r: any) => r.item_id === itemId) : null;
    if (!row || String(row.um).toUpperCase() !== "PZ" || row.gestionale === null)
      return NextResponse.json({ ok: false, error: "Articolo non trovato o unita' non supportata per le rettifiche" }, { status: 409 });

    if (teamsystem === row.gestionale)
      return NextResponse.json({ok:false,error:"La quantita TeamSystem non e cambiata"},{status:400});

    const { data, error } = await supabaseAdmin.rpc("save_inventory_quantity_adjustment", {
      p_header_id: headerId,
      p_baseline_check_id: preview.baseline.check_id,
      p_item_id: itemId,
      p_teamsystem_qty: teamsystem,
      p_reason: reason,
      p_username: String(session.username || "admin"),
      p_expected_revision: revision,
    });
    if (error) return NextResponse.json({ ok:false, error:error.message }, { status:409 });
    return NextResponse.json({ok:true,result:data});
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "Errore rettifica";
    return NextResponse.json({ ok:false,error:message }, { status:/FORBIDDEN/.test(message)?403:500 });
  }
}
