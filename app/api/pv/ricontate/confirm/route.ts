// app/api/pv/ricontate/confirm/route.ts
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuid = (v: unknown) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const validAmount = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 1_000_000_000;

export async function POST(req: Request) {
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
    await requirePvAccess(access, pvId, "write");
    const body = await req.json().catch(() => null);
    if (!body || !uuid(body.request_id) || typeof body.operatore !== "string" || !body.operatore.trim() || body.operatore.trim().length > 80 || !Array.isArray(body.rows) || body.rows.length === 0 || body.rows.length > 3000) {
      return NextResponse.json({ ok: false, error: "Richiesta o operatore non validi" }, { status: 400 });
    }
    const ids = new Set<string>();
    for (const row of body.rows) {
      if (!row || !uuid(row.item_id) || ids.has(row.item_id) || !validAmount(row.qty) || !validAmount(row.qty_gr) || !validAmount(row.qty_ml)) {
        return NextResponse.json({ ok: false, error: "Articoli o quantità non validi o duplicati" }, { status: 400 });
      }
      ids.add(row.item_id);
    }
    // La funzione SQL verifica nuovamente proprietario, quantità, sessione e articoli.
    // Registra quantità proposte e storico in una transazione; NON aggiorna inventario e PV-STOCK.
    const { data, error } = await supabaseAdmin.rpc("confirm_guided_inventory_recount", {
      p_request_id: body.request_id,
      p_pv_id: pvId,
      p_username: session.username,
      p_operatore: body.operatore.trim(),
      p_rows: body.rows,
    });
    if (error) {
      const message = error.message || "Errore salvataggio transazione";
      const status = /non autorizzat|non trovata|non aperta|non corrispond|duplicat|non valid|mancant|già completat/i.test(message) ? 409 : 500;
      return NextResponse.json({ ok: false, error: message }, { status });
    }
    return NextResponse.json({ ok: true, ...(data || {}) });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "Errore conferma riconta";
    const status = message === "FORBIDDEN" ? 403 : message === "UNAUTHORIZED" ? 401 : 500;
    return NextResponse.json({ ok: false, error: message }, { status });
  }
}
