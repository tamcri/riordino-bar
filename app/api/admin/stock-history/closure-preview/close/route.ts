import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { GET as getPreview } from "../route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const isUuid = (v: unknown) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);

export async function POST(req: Request) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);
  if (!session || session.role !== "admin") {
    return NextResponse.json({ ok: false, error: "Non autorizzato" }, { status: 401 });
  }
  try {
    const access = await resolvePvAccess(session);
    if (access.profile !== "standard") return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
    const body = await req.json().catch(() => null);
    const headerId = body?.inventory_header_id;
    if (!isUuid(headerId)) return NextResponse.json({ ok: false, error: "Inventario non valido" }, { status: 400 });
    const { data: header, error: headerError } = await supabaseAdmin.from("inventories_headers")
      .select("id,pv_id").eq("id", headerId).maybeSingle();
    if (headerError) throw new Error(headerError.message);
    if (!header) return NextResponse.json({ ok: false, error: "Inventario non trovato" }, { status: 404 });
    await requirePvAccess(access, String(header.pv_id), "write");

    const previewUrl = new URL("/api/admin/stock-history/closure-preview", req.url);
    previewUrl.searchParams.set("inventory_header_id", headerId);
    const source = await getPreview(new Request(previewUrl.toString(), { headers: req.headers }));
    if (!source.ok) return source;
    const snapshot = await source.json();
    if (!snapshot?.ok || !snapshot?.available) {
      return NextResponse.json({ ok: false, error: snapshot?.reason || "Nessun confronto TeamSystem disponibile" }, { status: 409 });
    }
    if (snapshot.closed) return NextResponse.json({ ok: false, error: "Inventario gia' chiuso" }, { status: 409 });
    if ((snapshot.summary?.open_requests ?? 0) > 0) {
      return NextResponse.json({ ok: false, error: "Ci sono richieste di riconta aperte" }, { status: 409 });
    }

    if ((snapshot.summary?.pending_approval ?? 0) > 0) {
      return NextResponse.json({ ok: false, error: "Ricontate da approvare: carica TeamSystem e approva prima di chiudere" }, { status: 409 });
    }
    // Gli ID sono parte della fotografia calcolata dall'API, non una seconda
    // lettura effettuata piu' tardi (che rischierebbe di non rappresentarla).
    if (!Array.isArray(snapshot.check_ids) || snapshot.check_ids.length > 1000 ||
        !snapshot.check_ids.every(isUuid)) {
      throw new Error("Elenco verifiche della fotografia non valido");
    }
    const { data: result, error: closeError } = await supabaseAdmin.rpc("close_inventory_snapshot", {
      p_header_id: headerId,
      p_username: String(session.username || "admin"),
      p_snapshot: snapshot,
      p_expected_check_ids: snapshot.check_ids,
    });
    if (closeError) {
      const message = closeError.message || "Errore chiusura";
      return NextResponse.json({ ok: false, error: message }, { status: /chius|riconta|storico|confront|cambiat|differ|mancant/i.test(message) ? 409 : 500 });
    }
    return NextResponse.json({ ok: true, closure: result });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "Errore chiusura inventario";
    return NextResponse.json({ ok: false, error: message }, { status: /FORBIDDEN/.test(message) ? 403 : 500 });
  }
}
