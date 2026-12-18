import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const isoDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);

export async function GET(req: Request) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);
  if (!session || session.role !== "admin") {
    return NextResponse.json({ ok: false, error: "Non autorizzato" }, { status: 401 });
  }
  try {
    const access = await resolvePvAccess(session);
    if (access.profile !== "standard") return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
    const params = new URL(req.url).searchParams;
    const pvId = params.get("pv_id") ?? "";
    const dateFrom = params.get("date_from") ?? "";
    const dateTo = params.get("date_to") ?? "";
    const headerId = params.get("inventory_header_id") ?? "";
    if (!uuid(pvId)) return NextResponse.json({ ok: false, error: "Seleziona un PV valido." }, { status: 400 });
    if ((dateFrom && !isoDate(dateFrom)) || (dateTo && !isoDate(dateTo)) || (headerId && !uuid(headerId))) {
      return NextResponse.json({ ok: false, error: "Filtri non validi." }, { status: 400 });
    }
    if (dateFrom && dateTo && dateFrom > dateTo) return NextResponse.json({ ok: false, error: "Intervallo date non valido." }, { status: 400 });
    await requirePvAccess(access, pvId, "read");

    // Per ogni sorgente sono letti gli ultimi 150 eventi; la UI segnala questo limite.
    let uploadsQ = supabaseAdmin.from("stock_history_uploads")
      .select("id, pv_id, inventory_header_id, category_id, subcategory_id, reference_date, uploaded_at, uploaded_by_username, source_type, original_filename, row_count, cancelled_at, cancelled_by_username, cancellation_reason")
      .eq("pv_id", pvId).order("uploaded_at", { ascending: false }).limit(150);
    let checksQ = supabaseAdmin.from("stock_history_checks")
      .select("id, pv_id, inventory_header_id, upload_id, category_id, subcategory_id, inventory_date, checked_at, checked_by_username, check_type, scope_type, cancelled_at, cancelled_by_username, cancellation_reason")
      .eq("pv_id", pvId).order("checked_at", { ascending: false }).limit(150);
    if (dateFrom) { uploadsQ = uploadsQ.gte("reference_date", dateFrom); checksQ = checksQ.gte("inventory_date", dateFrom); }
    if (dateTo) { uploadsQ = uploadsQ.lte("reference_date", dateTo); checksQ = checksQ.lte("inventory_date", dateTo); }
    if (headerId) { uploadsQ = uploadsQ.eq("inventory_header_id", headerId); checksQ = checksQ.eq("inventory_header_id", headerId); }

    let headersQ = supabaseAdmin.from("inventories_headers")
      .select("id, inventory_date, label, category_id, subcategory_id, rapid_session_id")
      .eq("pv_id", pvId).order("inventory_date", { ascending: false }).limit(400);
    if (dateFrom) headersQ = headersQ.gte("inventory_date", dateFrom);
    if (dateTo) headersQ = headersQ.lte("inventory_date", dateTo);

    const closuresQ = supabaseAdmin.from("inventory_closures")
      .select("inventory_header_id, closed_at, closed_by_username").eq("pv_id", pvId);
    let approvalsQ = supabaseAdmin.from("inventory_recount_approvals")
      .select("id,inventory_header_id,approved_at,approved_by_username,items_count,check_id")
      .eq("pv_id",pvId).order("approved_at",{ascending:false}).limit(150);
    if (headerId) approvalsQ=approvalsQ.eq("inventory_header_id",headerId);
    const [uploadsRes, checksRes, headersRes, closuresRes, approvalsRes] = await Promise.all([uploadsQ, checksQ, headersQ, closuresQ, approvalsQ]);
    if (uploadsRes.error || checksRes.error || headersRes.error || closuresRes.error || approvalsRes.error) {
      throw new Error(uploadsRes.error?.message || checksRes.error?.message || headersRes.error?.message || closuresRes.error?.message || approvalsRes.error?.message || "Errore lettura storico");
    }
    const headers = headersRes.data ?? [];
    const labels = new Map(headers.map((h: any) => [String(h.id), String(h.label || "Inventario senza nome")]));
    const uploads = (uploadsRes.data ?? []).map((r: any) => ({
      id: r.id, kind: "upload" as const, type: r.source_type, timestamp: r.uploaded_at,
      date: r.reference_date, operator: r.uploaded_by_username, header_id: r.inventory_header_id,
      label: labels.get(String(r.inventory_header_id)) || "Inventario", filename: r.original_filename,
      row_count: r.row_count, cancelled_at: r.cancelled_at, cancelled_by_username: r.cancelled_by_username, cancellation_reason: r.cancellation_reason,
    }));
    const checks = (checksRes.data ?? []).map((r: any) => ({
      id: r.id, kind: "check" as const, type: r.check_type, timestamp: r.checked_at,
      date: r.inventory_date, operator: r.checked_by_username, header_id: r.inventory_header_id,
      label: labels.get(String(r.inventory_header_id)) || "Inventario", scope_type: r.scope_type,
      upload_id: r.upload_id ?? null, cancelled_at: r.cancelled_at, cancelled_by_username: r.cancelled_by_username, cancellation_reason: r.cancellation_reason,
    }));
    const visibleHeaderIds = new Set(headers.map(h=>String(h.id)));
    const approvals = (approvalsRes.data ?? []).filter(r=> visibleHeaderIds.has(String(r.inventory_header_id))).map((r: any) => ({
      id: r.id, kind: "approval" as const, type: "approval", timestamp: r.approved_at,
      date: String(r.approved_at).slice(0,10), operator: r.approved_by_username,
      header_id: r.inventory_header_id,
      label: labels.get(String(r.inventory_header_id)) || "Inventario",
      items_count: r.items_count,
      check_id: r.check_id,
    }));
    const events = [...uploads, ...checks, ...approvals].sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
    return NextResponse.json({ ok: true, events, headers,
      closures: (closuresRes.data ?? []).map((r: any) => ({
        inventory_header_id: r.inventory_header_id,
        closed_at: r.closed_at,
        closed_by_username: r.closed_by_username,
      })),
      limited: (uploadsRes.data?.length ?? 0) === 150 || (checksRes.data?.length ?? 0) === 150 || (approvalsRes.data?.length ?? 0) === 150 || headers.length === 400 });
  } catch (e: any) {
    const message = e instanceof Error ? e.message : "Errore caricamento storico";
    const status = message === "FORBIDDEN" ? 403 : message === "UNAUTHORIZED" ? 401 : 500;
    return NextResponse.json({ ok: false, error: message }, { status });
  }
}
