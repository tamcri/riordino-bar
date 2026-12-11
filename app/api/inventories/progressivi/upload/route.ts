// app/api/inventories/progressivi/upload/route.ts
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";
import * as XLSX from "xlsx";

export const runtime = "nodejs";

function isUuid(v: string | null) {
  if (!v) return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v.trim());
}

function isIsoDate(v: string | null) {
  if (!v) return false;
  return /^\d{4}-\d{2}-\d{2}$/.test(v.trim());
}

function normCell(v: any) {
  return String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/\./g, "")
    .replace(/\s+/g, " ");
}

function isTotalRowCode(v: any) {
  const s = String(v ?? "").trim().toLowerCase().replace(/\s+/g, "");
  if (!s) return false;
  return s === "totale" || s.includes("totalegenerale");
}

/**
 * Parser numerico robusto:
 * - "1.234,56" => 1234.56
 * - "13.375"   => 13.375
 * - "13,375"   => 13.375
 */
function toNum(v: any): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;

  const raw = String(v).trim();
  if (!raw) return null;

  let s = raw.replace(/\s+/g, "");

  const hasDot = s.includes(".");
  const hasComma = s.includes(",");

  if (hasDot && hasComma) {
    s = s.replace(/\./g, "").replace(",", ".");
  } else if (hasComma && !hasDot) {
    s = s.replace(",", ".");
  }

  const x = Number(s);
  return Number.isFinite(x) ? x : null;
}

// equivalenza PZ + frazione (ML o GR) se presenti
function toEquivQty(row: any): number {
  const qty = Number(row?.qty ?? 0) || 0;

  const volume = Number(row?.items?.volume_ml_per_unit ?? 0) || 0;
  const qty_ml = Number(row?.qty_ml ?? 0) || 0;

  const pesoKg = Number(row?.items?.peso_kg ?? 0) || 0;
  const qty_gr = Number(row?.qty_gr ?? 0) || 0;

  if (volume > 0) {
    const frac = qty_ml > 0 ? qty_ml / volume : 0;
    return qty + frac;
  }

  if (pesoKg > 0) {
    const denom = pesoKg * 1000;
    const frac = denom > 0 && qty_gr > 0 ? qty_gr / denom : 0;
    return qty + frac;
  }

  return qty;
}

async function getExcludedCategoryIds() {
  const { data, error } = await supabaseAdmin
    .from("categories")
    .select("id,name,slug")
    .eq("is_active", true);

  if (error) throw error;

  const ids = new Set<string>();
  for (const c of data || []) {
    const name = String((c as any)?.name ?? "").toLowerCase();
    const slug = String((c as any)?.slug ?? "").toLowerCase();
    if (name.includes("tabacc") || slug.includes("tabacc")) ids.add((c as any).id);
    if (name.includes("gratta") || name.includes("vinci") || slug.includes("gratta")) {
      ids.add((c as any).id);
    }
  }
  return ids;
}

function findHeaderRow(aoa: any[][]) {
  for (let i = 0; i < Math.min(aoa.length, 60); i++) {
    const row = aoa[i] || [];
    const tokens = new Set(row.map(normCell));
    const hasCod = tokens.has("cod articolo") || tokens.has("codice articolo") || tokens.has("cod");
    const hasCar = tokens.has("tot carico qta1");
    const hasSca = tokens.has("tot scarico qta1");
    if (hasCod && hasCar && hasSca) return i;
  }
  return -1;
}

function buildHeaders(aoa: any[][], headerRowIdx: number) {
  const h1 = (aoa[headerRowIdx] || []).map((x) => String(x ?? "").trim());
  const h2 = (aoa[headerRowIdx + 2] || []).map((x) => String(x ?? "").trim());
  const headers: string[] = [];

  const maxLen = Math.max(h1.length, h2.length);
  for (let c = 0; c < maxLen; c++) {
    const a = String(h1[c] ?? "").trim();
    const b = String(h2[c] ?? "").trim();

    if (a && b && normCell(b) === "fiscale" && normCell(a).startsWith("giacenza qta1")) {
      headers[c] = `${a} ${b}`;
    } else if (a) {
      headers[c] = a;
    } else {
      headers[c] = "";
    }
  }

  return headers;
}

async function hasRecountEventsForHeader(headerId: string | null): Promise<boolean> {
  if (!headerId || !isUuid(headerId)) return false;

  const { count, error } = await supabaseAdmin
    .from("inventory_recount_events")
    .select("item_id", { count: "exact", head: true })
    .eq("inventory_header_id", headerId);

  if (error) {
    throw new Error(`Errore controllo riconta: ${error.message}`);
  }

  return (count ?? 0) > 0;
}

async function invalidateProgressiviReportSnapshotsForDate(
  pv_id: string,
  inventory_date: string
) {
  const { data: inventoryHeaders, error: inventoryHeadersErr } = await supabaseAdmin
    .from("inventories_headers")
    .select("id")
    .eq("pv_id", pv_id)
    .eq("inventory_date", inventory_date);

  if (inventoryHeadersErr) {
    throw new Error(
      `Errore lettura inventories_headers per invalidazione snapshot: ${inventoryHeadersErr.message}`
    );
  }

  const inventoryHeaderIds = Array.from(
    new Set(
      (inventoryHeaders ?? [])
        .map((row: any) => String(row?.id ?? "").trim())
        .filter(Boolean)
    )
  );

  if (inventoryHeaderIds.length === 0) return 0;

  const { data: snapshotHeadersCurrent, error: snapshotHeadersCurrentErr } = await supabaseAdmin
    .from("progressivi_report_headers")
    .select("id")
    .in("current_header_id", inventoryHeaderIds);

  if (snapshotHeadersCurrentErr) {
    throw new Error(
      `Errore lettura snapshot report current: ${snapshotHeadersCurrentErr.message}`
    );
  }

  const { data: snapshotHeadersPrevious, error: snapshotHeadersPreviousErr } = await supabaseAdmin
    .from("progressivi_report_headers")
    .select("id")
    .in("previous_header_id", inventoryHeaderIds);

  if (snapshotHeadersPreviousErr) {
    throw new Error(
      `Errore lettura snapshot report previous: ${snapshotHeadersPreviousErr.message}`
    );
  }

  const reportHeaderIds = Array.from(
    new Set(
      [
        ...(snapshotHeadersCurrent ?? []).map((row: any) => String(row?.id ?? "").trim()),
        ...(snapshotHeadersPrevious ?? []).map((row: any) => String(row?.id ?? "").trim()),
      ].filter(Boolean)
    )
  );

  if (reportHeaderIds.length === 0) return 0;

  const { error: deleteRowsErr } = await supabaseAdmin
    .from("progressivi_report_rows")
    .delete()
    .in("report_header_id", reportHeaderIds);

  if (deleteRowsErr) {
    throw new Error(
      `Errore cancellazione progressivi_report_rows: ${deleteRowsErr.message}`
    );
  }

  const { error: deleteHeadersErr } = await supabaseAdmin
    .from("progressivi_report_headers")
    .delete()
    .in("id", reportHeaderIds);

  if (deleteHeadersErr) {
    throw new Error(
      `Errore cancellazione progressivi_report_headers: ${deleteHeadersErr.message}`
    );
  }

  return reportHeaderIds.length;
}

// Storico append-only: ogni importazione riceve un nuovo identificativo.
// La pulizia sotto si usa solo per annullare una importazione non completata.
async function deleteUnfinishedHistoryUpload(uploadId: string): Promise<void> {
  const { error: rowsErr } = await supabaseAdmin
    .from("stock_history_upload_rows")
    .delete()
    .eq("upload_id", uploadId);
  if (rowsErr) throw rowsErr;

  const { error: uploadErr } = await supabaseAdmin
    .from("stock_history_uploads")
    .delete()
    .eq("id", uploadId);
  if (uploadErr) throw uploadErr;
}

async function saveHistoryUpload(input: {
  pvId: string;
  headerId: string | null;
  categoryId: string | null;
  subcategoryId: string | null;
  date: string;
  username: string;
  filename: string;
  rows: Array<{
    item_code: string;
    tot_carico_qta1: number | null;
    tot_scarico_qta1: number | null;
    giacenza_qta1_fiscale: number | null;
  }>;
}): Promise<string> {
  const { data: upload, error: uploadErr } = await supabaseAdmin
    .from("stock_history_uploads")
    .insert({
      pv_id: input.pvId,
      inventory_header_id: input.headerId,
      category_id: input.categoryId,
      subcategory_id: input.subcategoryId,
      reference_date: input.date,
      uploaded_by_username: input.username,
      source_type: "progressivi",
      original_filename: input.filename,
      row_count: input.rows.length,
    })
    .select("id")
    .single();
  if (uploadErr) throw uploadErr;
  const uploadId = String(upload.id);

  try {
    // Blocchi ridotti per evitare richieste eccessive verso PostgREST.
    const chunkSize = 300;
    for (let i = 0; i < input.rows.length; i += chunkSize) {
      const payload = input.rows.slice(i, i + chunkSize).map((row, offset) => ({
        upload_id: uploadId,
        row_number: i + offset + 1,
        item_code: row.item_code,
        qty_gestionale: row.giacenza_qta1_fiscale,
        tot_carico_qta1: row.tot_carico_qta1,
        tot_scarico_qta1: row.tot_scarico_qta1,
        raw_data: {
          giacenza_qta1_fiscale: row.giacenza_qta1_fiscale,
          tot_carico_qta1: row.tot_carico_qta1,
          tot_scarico_qta1: row.tot_scarico_qta1,
        },
      }));
      const { error } = await supabaseAdmin
        .from("stock_history_upload_rows")
        .insert(payload);
      if (error) throw error;
    }
  } catch (error) {
    try {
      await deleteUnfinishedHistoryUpload(uploadId);
    } catch (cleanupError) {
      console.error("[progressivi/upload] errore pulizia storico incompleto", cleanupError);
    }
    throw error;
  }
  return uploadId;
}

export async function POST(req: Request) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);
  if (!session || !["admin", "amministrativo"].includes(session.role)) {
    return NextResponse.json({ ok: false, error: "Non autorizzato" }, { status: 401 });
  }

  const fd = await req.formData();
  const file = fd.get("file") as File | null;
  const pv_id = String(fd.get("pv_id") ?? "").trim();
  const inventory_date = String(fd.get("inventory_date") ?? "").trim();
  const inventory_header_id_raw = String(fd.get("inventory_header_id") ?? "").trim();
  const inventory_header_id = inventory_header_id_raw || null;

  if (!file) {
    return NextResponse.json({ ok: false, error: "File mancante" }, { status: 400 });
  }
  if (!isUuid(pv_id)) {
    return NextResponse.json({ ok: false, error: "pv_id non valido" }, { status: 400 });
  }
  if (!isIsoDate(inventory_date)) {
    return NextResponse.json({ ok: false, error: "inventory_date non valida" }, { status: 400 });
  }
  if (inventory_header_id && !isUuid(inventory_header_id)) {
    return NextResponse.json(
      { ok: false, error: "inventory_header_id non valido" },
      { status: 400 }
    );
  }

  try {
    const access = await resolvePvAccess(session);
    if (access.profile !== "standard") {
      return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
    }
    await requirePvAccess(access, pv_id, "write");

    let headerCategoryId: string | null = null;
    let headerSubcategoryId: string | null = null;
    if (inventory_header_id) {
      const { data: headerRow, error: headerErr } = await supabaseAdmin
        .from("inventories_headers")
        .select("id,pv_id,inventory_date,category_id,subcategory_id")
        .eq("id", inventory_header_id)
        .maybeSingle();

      if (headerErr) {
        return NextResponse.json({ ok: false, error: headerErr.message }, { status: 500 });
      }

      if (!headerRow?.id) {
        return NextResponse.json(
          { ok: false, error: "inventory_header_id non trovato" },
          { status: 400 }
        );
      }

      if (
        String((headerRow as any).pv_id ?? "").trim() !== pv_id ||
        String((headerRow as any).inventory_date ?? "").trim() !== inventory_date
      ) {
        return NextResponse.json(
          {
            ok: false,
            error: "inventory_header_id non coerente con pv_id e inventory_date",
          },
          { status: 400 }
        );
      }
      headerCategoryId = headerRow.category_id ?? null;
      headerSubcategoryId = headerRow.subcategory_id ?? null;
    }

    const ab = await file.arrayBuffer();
    const wb = XLSX.read(ab, { type: "array" });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" }) as any[][];

    if (!aoa.length) {
      return NextResponse.json({ ok: false, error: "File vuoto" }, { status: 400 });
    }

    const headerRowIdx = findHeaderRow(aoa);
    if (headerRowIdx < 0) {
      return NextResponse.json(
        {
          ok: false,
          error: "Non trovo la riga intestazioni nel file. Controlla che sia il report 'Progressivi'.",
        },
        { status: 400 }
      );
    }

    const headers = buildHeaders(aoa, headerRowIdx);
    const keyToIdx = new Map<string, number>();
    headers.forEach((h, i) => {
      const k = normCell(h);
      if (k) keyToIdx.set(k, i);
    });

    const idxCod =
      keyToIdx.get("cod articolo") ??
      keyToIdx.get("codice articolo") ??
      keyToIdx.get("cod") ??
      null;
    const idxCar = keyToIdx.get("tot carico qta1") ?? null;
    const idxSca = keyToIdx.get("tot scarico qta1") ?? null;
    const idxFis =
      keyToIdx.get("giacenza qta1 fiscale") ??
      keyToIdx.get("giacenza qta1") ??
      null;

    if (idxCod === null || idxCar === null || idxSca === null || idxFis === null) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Colonne minime mancanti. Servono: 'Cod. Articolo', 'Tot carico qta1', 'Tot scarico qta1', 'Giacenza qta1 fiscale'.",
        },
        { status: 400 }
      );
    }

    const rowsToWrite: any[] = [];

    for (let r = headerRowIdx + 1; r < aoa.length; r++) {
      const row = aoa[r] || [];

      const code = String(row[idxCod] ?? "").trim();
      if (!code) continue;
      if (isTotalRowCode(code)) continue;

      const tot_carico_qta1 = toNum(row[idxCar]);
      const tot_scarico_qta1 = toNum(row[idxSca]);
      const giacenza_qta1_fiscale = toNum(row[idxFis]);

      if (
        tot_carico_qta1 === null &&
        tot_scarico_qta1 === null &&
        giacenza_qta1_fiscale === null
      ) {
        continue;
      }

      rowsToWrite.push({
        inventory_header_id,
        pv_id,
        inventory_date,
        item_code: code,
        tot_carico_qta1,
        tot_scarico_qta1,
        giacenza_qta1_fiscale,
        created_by: session.username,
      });
    }

    if (!rowsToWrite.length) {
      return NextResponse.json(
        { ok: false, error: "Nessuna riga valida trovata nel file" },
        { status: 400 }
      );
    }

    // Lo storico viene creato PRIMA di toccare i Progressivi operativi.
    // Se fallisce, l'importazione si interrompe senza cancellare i dati attuali.
    const historyUploadId = await saveHistoryUpload({
      pvId: pv_id,
      headerId: inventory_header_id,
      categoryId: headerCategoryId,
      subcategoryId: headerSubcategoryId,
      date: inventory_date,
      username: String(session.username ?? ""),
      filename: file.name,
      rows: rowsToWrite,
    });

    // Nuova logica:
    // se abbiamo inventory_header_id cancelliamo solo il progressivo di quell'inventario.
    // Se manca, fallback legacy su pv_id + inventory_date.
    let deleteQuery = supabaseAdmin.from("inventory_progressivi_rows").delete();

    if (inventory_header_id) {
      deleteQuery = deleteQuery.eq("inventory_header_id", inventory_header_id);
    } else {
      deleteQuery = deleteQuery.eq("pv_id", pv_id).eq("inventory_date", inventory_date);
    }

    const { error: deleteErr } = await deleteQuery;

    if (deleteErr) {
      await deleteUnfinishedHistoryUpload(historyUploadId).catch((e) =>
        console.error("[progressivi/upload] cleanup dopo delete fallita", e)
      );
      return NextResponse.json({ ok: false, error: deleteErr.message }, { status: 500 });
    }

    const { error: insertErr } = await supabaseAdmin
      .from("inventory_progressivi_rows")
      .insert(rowsToWrite);

    if (insertErr) {
      await deleteUnfinishedHistoryUpload(historyUploadId).catch((e) =>
        console.error("[progressivi/upload] cleanup dopo insert fallita", e)
      );
      return NextResponse.json({ ok: false, error: insertErr.message }, { status: 500 });
    }

    // Se esistono eventi di riconta per questo inventario, NON invalidiamo lo snapshot:
    // serve a mantenere le giacenze gestionali dei soli articoli non ricontati.
    let invalidated_report_snapshots = 0;
    try {
      const hasRecount =
        inventory_header_id ? await hasRecountEventsForHeader(inventory_header_id) : false;

      if (!hasRecount) {
  if (inventory_header_id) {
    // Recupera gli ID REALI dei report prima di eliminarne le righe.
    const { data: snapshotHeaders, error: findErr } = await supabaseAdmin
      .from("progressivi_report_headers")
      .select("id")
      .eq("current_header_id", inventory_header_id);
    if (findErr) throw findErr;

    const reportIds = (snapshotHeaders ?? []).map((r) => String(r.id));
    if (reportIds.length > 0) {
      const { error: deleteRowsErr } = await supabaseAdmin
        .from("progressivi_report_rows")
        .delete()
        .in("report_header_id", reportIds);
      if (deleteRowsErr) throw deleteRowsErr;

      const { error: deleteHeaderErr } = await supabaseAdmin
        .from("progressivi_report_headers")
        .delete()
        .in("id", reportIds);
      if (deleteHeaderErr) throw deleteHeaderErr;
    }
    invalidated_report_snapshots = reportIds.length;
  } else {
    // fallback legacy (se manca header_id)
    invalidated_report_snapshots = await invalidateProgressiviReportSnapshotsForDate(
      pv_id,
      inventory_date
    );
  }
}
    } catch (e: any) {
      console.error("[progressivi/upload] snapshot invalidate error", e);
      return NextResponse.json(
        {
          ok: false,
          error: e?.message || "Progressivo salvato, ma invalidazione snapshot report fallita",
        },
        { status: 500 }
      );
    }

    // Parte legacy invariata
    const { data: prevHeader, error: prevErr } = await supabaseAdmin
      .from("inventory_progressivi_rows")
      .select("inventory_date")
      .eq("pv_id", pv_id)
      .lt("inventory_date", inventory_date)
      .order("inventory_date", { ascending: false })
      .limit(1);

    if (prevErr) throw prevErr;

    const prev_date = (prevHeader?.[0] as any)?.inventory_date
      ? String((prevHeader?.[0] as any).inventory_date)
      : null;

    const { data: curRows, error: curErr } = await supabaseAdmin
      .from("inventory_progressivi_rows")
      .select("item_code, tot_carico_qta1, tot_scarico_qta1, giacenza_qta1_fiscale")
      .eq("pv_id", pv_id)
      .eq("inventory_date", inventory_date);

    if (curErr) throw curErr;

    const prevMap = new Map<string, any>();
    if (prev_date) {
      const { data: prevRows, error: prevRowsErr } = await supabaseAdmin
        .from("inventory_progressivi_rows")
        .select("item_code, tot_carico_qta1, tot_scarico_qta1, giacenza_qta1_fiscale")
        .eq("pv_id", pv_id)
        .eq("inventory_date", prev_date);

      if (prevRowsErr) throw prevRowsErr;
      for (const pr of prevRows || []) {
        prevMap.set(String((pr as any).item_code), pr);
      }
    }

    const excluded = await getExcludedCategoryIds();

    const { data: invNow, error: invNowErr } = await supabaseAdmin
      .from("inventories")
      .select("qty, qty_ml, qty_gr, items:items(code, category_id, volume_ml_per_unit, peso_kg)")
      .eq("pv_id", pv_id)
      .eq("inventory_date", inventory_date);

    if (invNowErr) throw invNowErr;

    const invNowMap = new Map<string, number>();
    for (const rr of invNow || []) {
      const code2 = String((rr as any)?.items?.code ?? "").trim();
      const catId = String((rr as any)?.items?.category_id ?? "").trim();
      if (!code2) continue;
      if (catId && excluded.has(catId)) continue;
      invNowMap.set(code2, toEquivQty(rr));
    }

    const invPrevMap = new Map<string, number>();
    if (prev_date) {
      const { data: invPrev, error: invPrevErr } = await supabaseAdmin
        .from("inventories")
        .select("qty, qty_ml, qty_gr, items:items(code, category_id, volume_ml_per_unit, peso_kg)")
        .eq("pv_id", pv_id)
        .eq("inventory_date", prev_date);

      if (invPrevErr) throw invPrevErr;

      for (const rr of invPrev || []) {
        const code2 = String((rr as any)?.items?.code ?? "").trim();
        const catId = String((rr as any)?.items?.category_id ?? "").trim();
        if (!code2) continue;
        if (catId && excluded.has(catId)) continue;
        invPrevMap.set(code2, toEquivQty(rr));
      }
    }

    return NextResponse.json({
      ok: true,
      rows: rowsToWrite.length,
      history_upload_id: historyUploadId,
      prev_date,
      invalidated_report_snapshots,
    });
  } catch (e: any) {
    console.error("[progressivi/upload] error", e);
    const message = e?.message || "Errore upload progressivi";
    return NextResponse.json({ ok: false, error: message }, {
      status: message === "FORBIDDEN" ? 403 : message === "UNAUTHORIZED" ? 401 : 500,
    });
  }
}