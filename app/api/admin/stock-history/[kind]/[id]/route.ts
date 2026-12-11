import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

export async function GET(_req: Request, { params }: { params: { kind: string; id: string } }) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);
  if (!session || session.role !== "admin") return NextResponse.json({ ok: false, error: "Non autorizzato" }, { status: 401 });
  if (!uuid(params.id) || !["upload", "check"].includes(params.kind)) {
    return NextResponse.json({ ok: false, error: "Operazione non valida" }, { status: 400 });
  }
  try {
    const access = await resolvePvAccess(session);
    if (access.profile !== "standard") return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
    const isUpload = params.kind === "upload";
    const parentTable = isUpload ? "stock_history_uploads" : "stock_history_checks";
    const childTable = isUpload ? "stock_history_upload_rows" : "stock_history_check_rows";
    const foreignKey = isUpload ? "upload_id" : "check_id";
    const parentRes = await supabaseAdmin.from(parentTable).select("*").eq("id", params.id).maybeSingle();
    if (parentRes.error) throw new Error(parentRes.error.message);
    if (!parentRes.data) return NextResponse.json({ ok: false, error: "Operazione non trovata" }, { status: 404 });
    await requirePvAccess(access, String(parentRes.data.pv_id), "read");

    // Paginazione interna per evitare il limite predefinito di 1000 righe PostgREST.
    const rows: any[] = [];
    for (let from = 0; from < 12000; from += 500) {
      const res = await supabaseAdmin.from(childTable).select("*")
        .eq(foreignKey, params.id).order("row_number", { ascending: true }).range(from, from + 499);
      if (res.error) throw new Error(res.error.message);
      rows.push(...(res.data ?? []));
      if ((res.data?.length ?? 0) < 500) break;
    }
    return NextResponse.json({ ok: true, header: parentRes.data, rows, truncated: rows.length === 12000 });
  } catch (e: any) {
    const message = e instanceof Error ? e.message : "Errore lettura dettaglio";
    const status = message === "FORBIDDEN" ? 403 : message === "UNAUTHORIZED" ? 401 : 500;
    return NextResponse.json({ ok: false, error: message }, { status });
  }
}
