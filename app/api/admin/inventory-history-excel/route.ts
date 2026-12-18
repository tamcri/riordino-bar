import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import ExcelJS from "exceljs";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { GET as getClosurePreview } from "../stock-history/closure-preview/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const numeric = (value: unknown): number | null => value == null || value === "" || !Number.isFinite(Number(value)) ? null : Number(value);
const plain = (value: unknown): string => String(value ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 1000);
const safeText = (value: unknown): string => {
  const s = plain(value);
  return /^[=+@\-]/.test(s) ? `'${s}` : s;
};
const numberFormat = '#,##0.###;[Red]-#,##0.###;0';
const euroFormat = '#,##0.00 "€";[Red]-#,##0.00 "€";0.00 "€"';

type ReportRow = {
  item_id?: string | null; code?: string; description?: string; um?: string;
  fisico?: number | null; gestionale?: number | null; original_gestionale?: number | null;
  difference?: number | null; value?: number | null; recounted?: boolean;
  adjustment?: { reason?: string; changed_by_username?: string; changed_at?: string } | null;
};
type Inventory = {
  id: string; date: string; label: string; status: "Definitivo";
  rows: ReportRow[]; shortage: number | null; surplus: number | null;
  warning: string;
};


export async function GET(req: Request) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);
  if (!session || session.role !== "admin") return NextResponse.json({ ok: false, error: "Non autorizzato" }, { status: 401 });
  try {
    const access = await resolvePvAccess(session);
    if (access.profile !== "standard") return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
    const params = new URL(req.url).searchParams;
    const pvId = params.get("pv_id") ?? "";
    const categoryId = params.get("category_id") ?? "";
    const from = params.get("date_from") ?? "";
    const to = params.get("date_to") ?? "";
    const onlyAnomalies = params.get("only_anomalies") === "true";
    if (!uuid(pvId) || !uuid(categoryId) || !datePattern.test(from) || !datePattern.test(to) || from > to ||
      !Number.isFinite(Date.parse(`${from}T12:00:00Z`)) || !Number.isFinite(Date.parse(`${to}T12:00:00Z`))) {
      return NextResponse.json({ ok: false, error: "Seleziona PV, categoria e un intervallo valido." }, { status: 400 });
    }
    const days = Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000);
    if (days > 366) return NextResponse.json({ ok: false, error: "Periodo massimo: 366 giorni per esportazione." }, { status: 400 });
    await requirePvAccess(access, pvId, "read");

    const [pvRes, catRes, headsRes] = await Promise.all([
      supabaseAdmin.from("pvs").select("code,name").eq("id", pvId).single(),
      supabaseAdmin.from("categories").select("name").eq("id", categoryId).single(),
      supabaseAdmin.from("inventories_headers")
        .select("id,inventory_date,label,category_id,subcategory_id")
        .eq("pv_id", pvId).gte("inventory_date", from).lte("inventory_date", to)
        .order("inventory_date", { ascending: true }).order("id", { ascending: true }).limit(151),
    ]);
    if (pvRes.error || catRes.error || headsRes.error || !pvRes.data || !catRes.data) throw new Error(pvRes.error?.message || catRes.error?.message || headsRes.error?.message || "PV o categoria non disponibili");
    if ((headsRes.data ?? []).length > 150) return NextResponse.json({ ok: false, error: "Oltre 150 inventari nel periodo: riduci l'intervallo." }, { status: 409 });
    const allHeaders = headsRes.data ?? [];
    // La categoria delle righe è verificata rispetto al catalogo, anche quando
    // l'intestazione dell'inventario è generale e comprende più categorie.
    const allowedItems = new Set<string>();
    const allowedCodes = new Set<string>();
    for (let offset = 0; offset < 100000; offset += 500) {
      const { data, error } = await supabaseAdmin.from("items")
        .select("id,code").eq("category_id", categoryId).order("id", { ascending: true }).range(offset, offset + 499);
      if (error) throw new Error(error.message);
      for (const item of data ?? []) {
        allowedItems.add(String(item.id));
        if (item.code) allowedCodes.add(String(item.code).trim().toUpperCase());
      }
      if ((data ?? []).length < 500) break;
      if (offset >= 99500) throw new Error("Catalogo categoria troppo grande per un export completo.");
    }
    const inventories: Inventory[] = [];
    const excluded: { date: string; label: string; reason: string }[] = [];
    let totalRows = 0;
    for (const head of allHeaders) {
      // Inventari con una categoria diversa e specifica non appartengono alla selezione.
      if (head.category_id && String(head.category_id) !== categoryId) continue;
      // Lo storico definitivo considera solo le fotografie congelate alla chiusura.
      // Gli inventari ancora in verifica non sono rilevazioni definitive.
      const { data: savedClosure, error: savedClosureError } = await supabaseAdmin
        .from("inventory_closures")
        .select("snapshot")
        .eq("inventory_header_id", head.id).maybeSingle();
      if (savedClosureError) throw new Error(savedClosureError.message);
      if (!savedClosure) continue;
      const previewUrl = new URL("/api/admin/stock-history/closure-preview", req.url);
      previewUrl.searchParams.set("inventory_header_id", String(head.id));
      const response = await getClosurePreview(new Request(previewUrl.toString(), { headers: req.headers }));
      const preview = await response.json().catch(() => null);
      if (!response.ok || !preview?.ok) throw new Error(`Anteprima ${plain(head.label)}: ${plain(preview?.error || "errore lettura")}`);
      if (preview.closed !== true || !preview.available || !Array.isArray(preview.rows)) {
        excluded.push({ date: head.inventory_date, label: plain(head.label), reason: plain(preview.reason || "Confronto assente") });
        continue;
      }
      const filtered = (preview.rows as ReportRow[]).filter(row =>
        (row.item_id && allowedItems.has(String(row.item_id))) ||
        (!row.item_id && allowedCodes.has(String(row.code ?? "").trim().toUpperCase())));
      if (!filtered.length) continue;
      totalRows += filtered.length;
      if (totalRows > 120000) return NextResponse.json({ ok: false, error: "Troppi articoli nel periodo: riduci l'intervallo." }, { status: 409 });
      const moneyValues = filtered.map(row => numeric(row.value)).filter((v): v is number => v !== null);
      inventories.push({
        id: String(head.id), date: head.inventory_date, label: plain(head.label) || "Inventario",
        status: "Definitivo", rows: filtered,
        shortage: moneyValues.filter(v => v < 0).reduce((a, b) => a - b, 0),
        surplus: moneyValues.filter(v => v > 0).reduce((a, b) => a + b, 0),
        warning: (preview.summary?.open_requests || preview.summary?.pending_approval) ? "Riconta aperta o da approvare" : "",
      });
    }

    // REPORT LEGGIBILE: due soli fogli, nessun saldo o compensazione.
    const book = new ExcelJS.Workbook();
    book.creator = "3M CONTROL";
    book.created = new Date();
    const category = plain(catRes.data.name);
    const pvName = `${plain(pvRes.data.code)} - ${plain(pvRes.data.name)}`;
    // Stile in bianco e nero come Report Progressivi: leggibile anche in stampa.
    const black = "FF111111";
    const red = "FFC00000";
    const grey = "FF555555";
    const lightGrey = "FFF5F5F5";
    const mediumGrey = "FFE6E6E6";
    const white = "FFFFFFFF";
    const lineGrey = "FFAAAAAA";
    const borderBottom: ExcelJS.Border = { style: "thin", color: { argb: lineGrey } };
    const fill = (argb: string): ExcelJS.Fill => ({ type: "pattern", pattern: "solid", fgColor: { argb } });
    const title = (sheet: ExcelJS.Worksheet, endColumn: number, label: string) => {
      sheet.mergeCells(1, 1, 1, endColumn);
      const c = sheet.getCell(1, 1);
      c.value = label;
      c.font = { name: "Aptos", bold: true, size: 15, color: { argb: black } };
      c.fill = fill(white);
      c.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
      sheet.getRow(1).height = 36;
      sheet.mergeCells(2, 1, 2, endColumn);
      const s = sheet.getCell(2, 1);
      s.value = `${safeText(pvName)}   |   ${safeText(category)}   |   ${from} - ${to}`;
      s.font = { name: "Aptos", bold: true, color: { argb: grey }, size: 11 };
      s.fill = fill(white);
      s.alignment = { vertical: "middle", indent: 1 };
      sheet.getRow(2).height = 27;
      sheet.views = [{ state: "normal", showGridLines: false }];
      sheet.properties.defaultRowHeight = 20;
      sheet.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
    };
    const headerRow = (sheet: ExcelJS.Worksheet, rowNumber: number, lastColumn: number) => {
      const r = sheet.getRow(rowNumber);
      r.height = 43;
      for (let c = 1; c <= lastColumn; c++) {
        const cell = r.getCell(c);
        cell.fill = fill(lightGrey);
        cell.font = { name: "Aptos", bold: true, color: { argb: black }, size: 10 };
        cell.alignment = { vertical: "middle", horizontal: c < 3 ? "left" : "center", wrapText: true };
        cell.border = { bottom: borderBottom };
      }
    };
    // Foglio 1: valori ECONOMICI separati, non una differenza netta.
    const summary = book.addWorksheet("Riepilogo");
    summary.columns = [
      { width: 15 }, { width: 34 }, { width: 16 }, { width: 20 },
      { width: 20 }, { width: 19 }, { width: 32 },
    ];
    title(summary, 7, "3M CONTROL  |  RIEPILOGO DIFFERENZE");
    summary.mergeCells("A4:G4");
    summary.getCell("A4").value = "AMMANCHI ed ECCEDENZE sempre separati. Sono presenti soltanto inventari chiusi definitivamente.";
    summary.getCell("A4").font = { name: "Aptos", color: { argb: grey }, bold: true, size: 10 };
    summary.getRow(4).height = 24;
    const summaryHeaders = ["Data", "Inventario", "Stato", "Ammanchi €", "Eccedenze €", "Articoli con diff.", "Note"];
    summaryHeaders.forEach((v, i) => { summary.getRow(6).getCell(i + 1).value = v; });
    headerRow(summary, 6, 7);
    let summaryPos = 7;
    for (const inv of inventories) {
      const discrepancyCount = inv.rows.filter(r => numeric(r.difference) !== null && numeric(r.difference) !== 0).length;
      const cells = [inv.date, safeText(inv.label), inv.status, inv.shortage, inv.surplus, discrepancyCount,
        safeText(inv.warning)];
      const r = summary.getRow(summaryPos);
      cells.forEach((v, i) => { r.getCell(i + 1).value = v; });
      r.getCell(4).numFmt = euroFormat;
      r.getCell(5).numFmt = euroFormat;
      r.getCell(4).font = { bold: true, color: { argb: black } };
      r.getCell(5).font = { bold: true, color: { argb: black } };

      if (summaryPos % 2 === 0) for (const index of [1, 2, 6, 7]) r.getCell(index).fill = fill(lightGrey);
      r.height = 23;
      summaryPos++;
    }
    if (!inventories.length) {
      summary.mergeCells(summaryPos, 1, summaryPos, 7);
      summary.getCell(summaryPos, 1).value = "Nessun inventario con confronto TeamSystem per i filtri selezionati.";
      summaryPos++;
    }
    summary.autoFilter = { from: { row: 6, column: 1 }, to: { row: Math.max(6, summaryPos - 1), column: 7 } };
    summary.views = [{ state: "frozen", ySplit: 6 }];
    summaryPos += 2;
    summary.mergeCells(summaryPos, 1, summaryPos, 7);
    summary.getCell(summaryPos, 1).value = "IMPORTANTE: importi non disponibili restano vuoti; non sono considerati zero. Non sommare inventari di date diverse come fossero un'unica giacenza.";
    summary.getCell(summaryPos, 1).font = { italic: true, color: { argb: grey }, size: 10 };
    summary.getRow(summaryPos).height = 27;
    if (excluded.length) {
      summaryPos += 2;
      summary.getCell(summaryPos, 1).value = "Inventari definitivi senza confronto leggibile";
      summary.getCell(summaryPos, 1).font = { bold: true, color: { argb: grey } };
      for (const inv of excluded) {
        summaryPos++;
        summary.getRow(summaryPos).values = [inv.date, safeText(inv.label), safeText(inv.reason)];
      }
    }

    // Foglio 2: una riga per articolo, quattro colonne per inventario definitivo.
    // Nessun saldo netto o compensazione fra ammanchi ed eccedenze.
    type Article = { code: string; description: string; snapshots: Map<string, ReportRow> };
    const articles = new Map<string, Article>();
    for (const inv of inventories) for (const row of inv.rows) {
      const code = plain(row.code);
      const key = row.item_id ? `id:${row.item_id}` : `code:${code.toUpperCase()}`;
      let article = articles.get(key);
      if (!article) {
        article = { code, description: plain(row.description), snapshots: new Map() };
        articles.set(key, article);
      }
      article.snapshots.set(inv.id, row);
    }
    const ordered = [...articles.values()].filter(article =>
      !onlyAnomalies || [...article.snapshots.values()].some(row =>
        (numeric(row.difference) !== null && numeric(row.difference) !== 0) || Boolean(row.adjustment)))
      .sort((a, b) => a.code.localeCompare(b.code, "it", { numeric: true }));
    const trend = book.addWorksheet("Andamento articoli");
    const trendColumnCount = 3 + inventories.length * 4;
    trend.columns = [
      { width: 16 }, { width: 48 }, { width: 9 },
      ...inventories.flatMap(() => [{ width: 13 }, { width: 15 }, { width: 14 }, { width: 19 }]),
    ];
    title(trend, Math.max(3, trendColumnCount), "3M CONTROL  |  STORICO DEFINITIVO PER ARTICOLO");
    trend.mergeCells(4, 1, 4, Math.max(3, trendColumnCount));
    trend.getCell(4, 1).value = "Fisico e TeamSystem definitivi | Differenza = Fisico - TeamSystem | Valore in euro. Negativo = ammanco; positivo = eccedenza.";
    trend.getCell(4, 1).font = { color: { argb: grey }, size: 10 };
    trend.getRow(4).height = 23;
    trend.getCell(6, 1).value = "Codice";
    trend.getCell(6, 2).value = "Articolo";
    trend.getCell(6, 3).value = "UM";
    trend.mergeCells("A6:A7");
    trend.mergeCells("B6:B7");
    trend.mergeCells("C6:C7");
    inventories.forEach((inv, i) => {
      const c = i * 4 + 4;
      trend.mergeCells(6, c, 6, c + 3);
      trend.getCell(6, c).value = `${inv.date}  |  ${safeText(inv.label)}  |  DEFINITIVO`;
      ["Fisico", "TeamSystem", "Differenza", "Valore €"].forEach((label, k) => {
        trend.getCell(7, c + k).value = label;
      });
    });
    headerRow(trend, 6, trendColumnCount);
    headerRow(trend, 7, trendColumnCount);
    trend.getRow(6).height = 37;
    trend.getRow(7).height = 32;
    // Le intestazioni unite hanno sfondo grigio chiaro e testo nero.
    let rowIndex = 8;
    for (const article of ordered) {
      const row = trend.getRow(rowIndex);
      row.getCell(1).value = safeText(article.code);
      row.getCell(2).value = safeText(article.description);
      const firstWithUnit = [...article.snapshots.values()].find(x => x.um);
      row.getCell(3).value = plain(firstWithUnit?.um || "PZ");
      row.height = 23;
      if (rowIndex % 2 === 0) {
        for (let c = 1; c <= trendColumnCount; c++) row.getCell(c).fill = fill(lightGrey);
      }
      inventories.forEach((inv, i) => {
        const item = article.snapshots.get(inv.id);
        const qFisico = item ? numeric(item.fisico) : null;
        const qTeam = item ? numeric(item.gestionale) : null;
        const diff = item ? numeric(item.difference) : null;
        const eur = item ? numeric(item.value) : null;
        const col = 4 + i * 4;
        const values = [qFisico, qTeam, diff, eur];
        values.forEach((v, k) => {
          const c = row.getCell(col + k);
          c.value = v;
          c.numFmt = k === 3 ? euroFormat : numberFormat;
          c.alignment = { horizontal: "right", vertical: "middle" };
          if (rowIndex % 2 === 0 && k < 2) c.fill = fill(lightGrey);
        });
        for (const k of [2, 3]) {
          const c = row.getCell(col + k);
          const amount = values[k];
          if (amount === null) continue;
          if (amount !== 0) c.font = { color: { argb: amount < 0 ? red : black }, bold: true };
        }
        if (item?.adjustment) {
          const detail = `TeamSystem rettificato | originale: ${numeric(item.original_gestionale) ?? "non disponibile"} | nuovo: ${qTeam ?? "non disponibile"} | motivo: ${plain(item.adjustment.reason)} | Admin: ${plain(item.adjustment.changed_by_username)} | Data: ${plain(item.adjustment.changed_at)}`;
          row.getCell(col + 1).note = detail;
          row.getCell(col + 1).border = { bottom: { style: "medium", color: { argb: grey } } };
        }
      });
      rowIndex++;
    }
    if (!ordered.length) trend.getCell(8, 2).value = "Nessun articolo definitivo per i filtri selezionati.";
    // Totali separati in euro per ogni inventario; mai un saldo netto.
    const shortageRow = trend.getRow(rowIndex + 1);
    const surplusRow = trend.getRow(rowIndex + 2);
    shortageRow.getCell(2).value = "TOTALE AMMANCHI €";
    surplusRow.getCell(2).value = "TOTALE ECCEDENZE €";
    for (let i = 0; i < inventories.length; i++) {
      const valueCol = 7 + i * 4;
      shortageRow.getCell(valueCol).value = inventories[i].shortage;
      surplusRow.getCell(valueCol).value = inventories[i].surplus;
      shortageRow.getCell(valueCol).numFmt = euroFormat;
      surplusRow.getCell(valueCol).numFmt = euroFormat;
      shortageRow.getCell(valueCol).font = { bold: true, color: { argb: black } };
      surplusRow.getCell(valueCol).font = { bold: true, color: { argb: black } };
    }
    shortageRow.font = { bold: true };
    surplusRow.font = { bold: true };
    for (const total of [shortageRow, surplusRow]) {
      total.height = 25;
      for (let c = 1; c <= trendColumnCount; c++) {
        const cell = total.getCell(c);
        cell.fill = fill(mediumGrey);
        cell.border = { top: borderBottom };
      }
    }
    trend.autoFilter = { from: { row: 7, column: 1 }, to: { row: Math.max(8, rowIndex - 1), column: trendColumnCount } };
    trend.views = [{ state: "frozen", xSplit: 3, ySplit: 7, showGridLines: false }];
    // Più pagine in orizzontale, senza comprimere i caratteri quando ci sono molte date.
    trend.pageSetup.fitToWidth = 0;
    trend.pageSetup.fitToHeight = 0;
    trend.pageSetup.orientation = "landscape";
    // Il confronto attuale associa rettifiche al confronto TeamSystem corrente.
    // Le note nelle celle indicano la motivazione senza aggiungere altri fogli.
    const bytes = await book.xlsx.writeBuffer();
    const filename = `3M_CONTROL_storico_${plain(pvRes.data.code).replace(/[^a-zA-Z0-9_-]/g, "")}_${category.replace(/[^a-zA-Z0-9_-]/g, "_")}_${from}_${to}.xlsx`;
    return new NextResponse(bytes as ArrayBuffer, {
      status: 200,
      headers: {
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="${filename}"`,
        "cache-control": "no-store, private",
      },
    });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "Errore esportazione Excel";
    return NextResponse.json({ ok: false, error: message }, { status: message === "FORBIDDEN" ? 403 : 500 });
  }
}
