import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuid = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);

export async function POST(req: Request) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);
  if (!session || session.role !== "admin") {
    return NextResponse.json({ ok: false, error: "Solo l'Admin puo' approvare le ricontate" }, { status: 403 });
  }
  try {
    const access = await resolvePvAccess(session);
    if (access.profile !== "standard") return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
    const body = await req.json().catch(() => null);
    if (!uuid(body?.inventory_header_id) || !uuid(body?.check_id)) {
      return NextResponse.json({ ok: false, error: "Inventario o confronto non validi" }, { status: 400 });
    }
    const { data: header, error: headerError } = await supabaseAdmin
      .from("inventories_headers").select("pv_id").eq("id", body.inventory_header_id).maybeSingle();
    if (headerError) throw new Error(headerError.message);
    if (!header) return NextResponse.json({ ok: false, error: "Inventario inesistente" }, { status: 404 });
    await requirePvAccess(access, String(header.pv_id), "write");
    const { data, error } = await supabaseAdmin.rpc("approve_guided_inventory_recounts", {
      p_header_id: body.inventory_header_id,
      p_check_id: body.check_id,
      p_username: session.username,
    });
    if (error) {
      const message = error.message || "Impossibile approvare";
      return NextResponse.json({ ok: false, error: message }, { status: /chius|riconta|confront|TeamSystem|approv|mancant|duplicat|KG|verific/i.test(message) ? 409 : 500 });
    }
    return NextResponse.json({ ok: true, result: data });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "Errore approvazione";
    return NextResponse.json({ ok: false, error: message }, { status: message === "FORBIDDEN" ? 403 : 500 });
  }
}
