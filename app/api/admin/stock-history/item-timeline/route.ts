import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

type TimelineEvent = {
  id: string;
  kind: "upload" | "check";
  type: string;
  timestamp: string;
  inventory_date: string;
  operator: string | null;
  inventory_header_id: string | null;
  inventory_label: string;
  source_filename: string | null;
  item_code: string;
  description: string | null;
  was_counted: boolean | null;
  qty_inventory: number | null;
  qty_gestionale: number | null;
  difference_qty: number | null;
  old_qty: number | null;
  new_qty: number | null;
  old_qty_gr: number | null;
  new_qty_gr: number | null;
  old_qty_ml: number | null;
  new_qty_ml: number | null;
};

const quantity = (value: unknown): number | null =>
  value === null || value === undefined || value === "" || !Number.isFinite(Number(value))
    ? null : Number(value);

async function fetchParents(table: "stock_history_uploads" | "stock_history_checks", ids: string[], pvId: string) {
  const result = new Map<string, any>();
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await supabaseAdmin.from(table).select("*")
      .eq("pv_id", pvId).in("id", ids.slice(i, i + 100));
    if (error) throw new Error(error.message);
    for (const row of data ?? []) result.set(String(row.id), row);
  }
  return result;
}

export async function GET(req: Request) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);
  if (!session || session.role !== "admin") {
    return NextResponse.json({ ok: false, error: "Non autorizzato" }, { status: 401 });
  }
  try {
    const access = await resolvePvAccess(session);
    if (access.profile !== "standard") {
      return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
    }
    const params = new URL(req.url).searchParams;
    const pvId = params.get("pv_id") ?? "";
    const itemId = params.get("item_id") ?? "";
    if (!uuid(pvId) || !uuid(itemId)) {
      return NextResponse.json({ ok: false, error: "PV o articolo non valido" }, { status: 400 });
    }
    await requirePvAccess(access, pvId, "read");

    const itemRes = await supabaseAdmin.from("items")
      .select("id, code, description, um").eq("id", itemId).maybeSingle();
    if (itemRes.error) throw new Error(itemRes.error.message);
    if (!itemRes.data) {
      return NextResponse.json({ ok: false, error: "Articolo non trovato" }, { status: 404 });
    }

    // Eventi filtrati prima per articolo, poi verificati contro il PV del relativo header.
    // Un limite esplicito evita query senza limiti su storici molto lunghi.
    const [checkRowsRes, uploadRowsRes] = await Promise.all([
      supabaseAdmin.from("stock_history_check_rows")
        .select("check_id, item_code, description, was_counted, qty_inventory, qty_gestionale, difference_qty, old_qty, new_qty, old_qty_gr, new_qty_gr, old_qty_ml, new_qty_ml, created_at")
        .eq("item_id", itemId).order("created_at", { ascending: false }).limit(2000),
      supabaseAdmin.from("stock_history_upload_rows")
        .select("upload_id, item_code, description, qty_gestionale, created_at")
        .eq("item_id", itemId).order("created_at", { ascending: false }).limit(2000),
    ]);
    if (checkRowsRes.error || uploadRowsRes.error) {
      throw new Error(checkRowsRes.error?.message || uploadRowsRes.error?.message || "Errore lettura righe");
    }
    const checkRows = checkRowsRes.data ?? [];
    const uploadRows = uploadRowsRes.data ?? [];
    const checkIds = Array.from(new Set(checkRows.map((r: any) => String(r.check_id)).filter(Boolean)));
    const uploadIds = Array.from(new Set(uploadRows.map((r: any) => String(r.upload_id)).filter(Boolean)));
    const [checks, uploads] = await Promise.all([
      fetchParents("stock_history_checks", checkIds, pvId),
      fetchParents("stock_history_uploads", uploadIds, pvId),
    ]);
    const headerIds = Array.from(new Set([...checks.values(), ...uploads.values()]
      .map((r: any) => String(r.inventory_header_id ?? "")).filter((x) => uuid(x))));
    const headerLabels = new Map<string, string>();
    for (let i = 0; i < headerIds.length; i += 100) {
      const { data, error } = await supabaseAdmin.from("inventories_headers")
        .select("id, label").eq("pv_id", pvId).in("id", headerIds.slice(i, i + 100));
      if (error) throw new Error(error.message);
      for (const h of data ?? []) headerLabels.set(String(h.id), String(h.label || "Inventario"));
    }

    const events: TimelineEvent[] = [];
    for (const row of checkRows) {
      const parent = checks.get(String(row.check_id));
      if (!parent) continue;
      events.push({
        id: `${parent.id}:${row.item_code ?? itemId}`, kind: "check", type: String(parent.check_type),
        timestamp: String(parent.checked_at), inventory_date: String(parent.inventory_date),
        operator: parent.checked_by_username ?? null,
        inventory_header_id: parent.inventory_header_id ?? null,
        inventory_label: headerLabels.get(String(parent.inventory_header_id)) || "Inventario",
        source_filename: null, item_code: String(row.item_code ?? itemRes.data.code),
        description: row.description ?? itemRes.data.description ?? null,
        was_counted: row.was_counted ?? null,
        qty_inventory: quantity(row.qty_inventory), qty_gestionale: quantity(row.qty_gestionale),
        difference_qty: quantity(row.difference_qty), old_qty: quantity(row.old_qty),
        new_qty: quantity(row.new_qty), old_qty_gr: quantity(row.old_qty_gr),
        new_qty_gr: quantity(row.new_qty_gr), old_qty_ml: quantity(row.old_qty_ml),
        new_qty_ml: quantity(row.new_qty_ml),
      });
    }
    for (const row of uploadRows) {
      const parent = uploads.get(String(row.upload_id));
      if (!parent) continue;
      events.push({
        id: `${parent.id}:${row.item_code ?? itemId}`, kind: "upload", type: String(parent.source_type),
        timestamp: String(parent.uploaded_at), inventory_date: String(parent.reference_date),
        operator: parent.uploaded_by_username ?? null,
        inventory_header_id: parent.inventory_header_id ?? null,
        inventory_label: headerLabels.get(String(parent.inventory_header_id)) || "Inventario",
        source_filename: parent.original_filename ?? null,
        item_code: String(row.item_code ?? itemRes.data.code),
        description: row.description ?? itemRes.data.description ?? null,
        was_counted: null, qty_inventory: null, qty_gestionale: quantity(row.qty_gestionale),
        difference_qty: null, old_qty: null, new_qty: null, old_qty_gr: null,
        new_qty_gr: null, old_qty_ml: null, new_qty_ml: null,
      });
    }
    events.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    return NextResponse.json({
      ok: true, item: itemRes.data, events,
      limited: checkRows.length === 2000 || uploadRows.length === 2000,
    });
  } catch (e: any) {
    const message = e instanceof Error ? e.message : "Errore cronologia articolo";
    return NextResponse.json({ ok: false, error: message }, {
      status: message === "FORBIDDEN" ? 403 : message === "UNAUTHORIZED" ? 401 : 500,
    });
  }
}
