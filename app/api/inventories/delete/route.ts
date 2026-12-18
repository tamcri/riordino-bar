// app/api/inventories/delete/route.ts
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";

export const runtime = "nodejs";

function isUuid(v: string | null | undefined): v is string {
  return !!v && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v.trim());
}

function normNullParam(v: string | null) {
  const s = String(v ?? "").trim();
  return !s || s.toLowerCase() === "null" ? null : s;
}

function isIsoDate(v: string | null) {
  return !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);
}

export async function DELETE(req: Request) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);
  if (!session || session.role !== "admin") {
    return NextResponse.json({ ok: false, error: "Non autorizzato" }, { status: 401 });
  }

  let access: Awaited<ReturnType<typeof resolvePvAccess>>;
  try {
    access = await resolvePvAccess(session);
  } catch (error) {
    const message = error instanceof Error ? error.message : "UNAUTHORIZED";
    return NextResponse.json({ ok: false, error: message }, { status: message === "UNAUTHORIZED" ? 401 : 500 });
  }
  if (access.profile !== "standard") {
    return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
  }

  const url = new URL(req.url);
  const explicitHeaderId = (url.searchParams.get("header_id") || url.searchParams.get("id") || "").trim();
  let headerId = explicitHeaderId;

  // Compatibilita' con vecchie pagine che passano PV/data/categoria.
  // Non si cancella mai per filtri ampi: si risolve esattamente UN header.
  if (!headerId) {
    const pvId = (url.searchParams.get("pv_id") || "").trim();
    const date = (url.searchParams.get("inventory_date") || "").trim();
    const cat = normNullParam(url.searchParams.get("category_id"));
    const sub = normNullParam(url.searchParams.get("subcategory_id"));
    if (!isUuid(pvId) || !isIsoDate(date) || (cat && !isUuid(cat)) || (sub && !isUuid(sub))) {
      return NextResponse.json({ ok: false, error: "Parametri inventario non validi" }, { status: 400 });
    }

    try {
      await requirePvAccess(access, pvId, "write");
    } catch (error) {
      const message = error instanceof Error ? error.message : "FORBIDDEN";
      return NextResponse.json({ ok: false, error: message }, { status: message === "UNAUTHORIZED" ? 401 : 403 });
    }

    let q = supabaseAdmin.from("inventories_headers")
      .select("id")
      .eq("pv_id", pvId)
      .eq("inventory_date", date);
    q = cat ? q.eq("category_id", cat) : q.is("category_id", null);
    q = sub ? q.eq("subcategory_id", sub) : q.is("subcategory_id", null);
    const { data: heads, error: lookupError } = await q.limit(2);
    if (lookupError) return NextResponse.json({ ok: false, error: lookupError.message }, { status: 500 });
    if (!heads?.length) return NextResponse.json({ ok: true, already_deleted: true });
    if (heads.length !== 1) {
      return NextResponse.json({ ok: false, code: "DELETE_AMBIGUOUS", error: "Più inventari corrispondono ai filtri: seleziona un inventario preciso." }, { status: 409 });
    }
    headerId = String(heads[0].id);
  }

  if (!isUuid(headerId)) {
    return NextResponse.json({ ok: false, error: "header_id non valido" }, { status: 400 });
  }

  const { data: head, error: headError } = await supabaseAdmin
    .from("inventories_headers")
    .select("id, pv_id, label")
    .eq("id", headerId)
    .maybeSingle();
  if (headError) return NextResponse.json({ ok: false, error: headError.message }, { status: 500 });
  if (!head) return NextResponse.json({ ok: true, already_deleted: true });

  try {
    await requirePvAccess(access, head.pv_id, "write");
  } catch (error) {
    const message = error instanceof Error ? error.message : "FORBIDDEN";
    return NextResponse.json({ ok: false, error: message }, { status: message === "UNAUTHORIZED" ? 401 : 403 });
  }

  // Un'unica transazione SQL: se esiste una dipendenza che non possiamo
  // eliminare in sicurezza, la RPC fallisce SENZA cancellazioni parziali.
  const { data, error } = await supabaseAdmin.rpc("delete_inventory_with_initial_history", {
    p_header_id: headerId,
    p_expected_pv_id: head.pv_id,
  });
  if (error) {
    const blocked = /DELETE_BLOCKED|DELETE_NOT_FOUND/i.test(error.message);
    return NextResponse.json({
      ok: false,
      code: blocked ? "DELETE_BLOCKED" : "DELETE_FAILED",
      error: error.message,
    }, { status: blocked ? 409 : 500 });
  }

  return NextResponse.json({
    ok: true,
    deleted: data ?? {},
    deleted_header: { id: head.id, label: head.label ?? null },
  });
}
