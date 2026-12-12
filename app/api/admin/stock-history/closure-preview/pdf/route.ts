// Report provvisorio: stesso calcolo dell'anteprima web, nessuna scrittura sul database.
import { NextResponse } from "next/server";
import jsPDF from "jspdf";
import { GET as getClosurePreview } from "../route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ReportRow = {
  code: string;
  description: string;
  um: string;
  gestionale: number | null;
  fisico: number | null;
  counted: boolean;
  recounted: boolean;
  difference: number | null;
  value: number | null;
};

const amount = (v: number | null | undefined) => v == null ? "-" : Number(v).toLocaleString("it-IT", { maximumFractionDigits: 3 });
const euro = (v: number | null | undefined) => v == null ? "-" : `${Number(v).toLocaleString("it-IT", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} EUR`;
const clean = (v: unknown) => String(v ?? "").replace(/[\r\n\t]+/g, " ").trim();
const formattedClosureDate = (value: unknown) => {
  const raw = String(value ?? "").trim();
  if (!raw) return "-";
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return clean(raw);
  return new Intl.DateTimeFormat("it-IT", {
    timeZone: "Europe/Rome", day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(parsed).replace(",", " -");
};
const RED: [number, number, number] = [170, 35, 35];
const GREEN: [number, number, number] = [8, 118, 71];

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const mode = url.searchParams.get("mode") || "full";
    if (mode !== "full" && mode !== "synthetic") {
      return NextResponse.json({ ok: false, error: "Formato report non valido" }, { status: 400 });
    }

    const source = await getClosurePreview(req);
    if (!source.ok) return source;
    const data = await source.json();
    if (!data?.ok) return NextResponse.json({ ok: false, error: data?.error || "Errore anteprima" }, { status: 500 });
    if (!data.available) return NextResponse.json({ ok: false, error: data.reason || "Non esiste un confronto TeamSystem" }, { status: 409 });

    const allRows = (Array.isArray(data.rows) ? data.rows : []) as ReportRow[];
    // Sintetico = solo differenze effettivamente confrontabili e diverse da zero.
    // Nessun conteggio mancante viene assimilato a una differenza negativa.
    const rows = mode === "synthetic"
      ? allRows.filter((r) => r.difference !== null && r.difference !== 0)
      : allRows;
    const isClosed = data.closed === true;
    const head = data.header || {};
    const summary = data.summary || {};
    const missingPieces = allRows.reduce((total, row) =>
      total + (row.difference !== null && row.difference < 0 && String(row.um).toUpperCase() === "PZ" ? -row.difference : 0), 0);
    const extraPieces = allRows.reduce((total, row) =>
      total + (row.difference !== null && row.difference > 0 && String(row.um).toUpperCase() === "PZ" ? row.difference : 0), 0);
    const missingWithoutPrice = allRows.filter((r) => r.difference !== null && r.difference < 0 && r.value === null).length;

    const pdf = new jsPDF({ orientation: "landscape", unit: "mm", format: "a4", compress: true });
    const W = 297;
    const H = 210;
    const left = 14;
    const right = 283;
    const bottom = H - 19;
    let y = 0;
    let page = 0;

    function setBlack() { pdf.setTextColor(0, 0, 0); }
    function pageHeader() {
      page++;
      if (page > 1) pdf.addPage();
      setBlack();
      pdf.setFont("helvetica", "bold");
      pdf.setFontSize(13);
      pdf.text("3M CONTROL  |  Report inventario", left, 13);
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(8.5);
      pdf.text(isClosed ? "DEFINITIVO - INVENTARIO CHIUSO" : "PROVVISORIO - NON DEFINITIVO", left, 20);
      pdf.text(`Pagina ${page}`, right, 20, { align: "right" });
      pdf.setDrawColor(0, 0, 0);
      pdf.setLineWidth(0.35);
      pdf.line(left, 24, right, 24);
      y = 31;
    }
    function footer() {
      pdf.setDrawColor(0, 0, 0);
      pdf.setLineWidth(0.15);
      pdf.line(left, H - 13, right, H - 13);
      setBlack();
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(7);
      pdf.text(isClosed
        ? `Inventario chiuso il ${formattedClosureDate(data.closure?.closed_at)} da ${clean(data.closure?.closed_by_username || "-")}. Fotografia definitiva.`
        : "Documento provvisorio - non certifica la chiusura dell'inventario.", left, H - 8);
    }
    function newPage() { footer(); pageHeader(); }
    function ensureRoom(height: number, withHeading = false) {
      if (y + height > bottom) {
        newPage();
        if (withHeading) rowHeading();
      }
    }
    function writeWrapped(t: string, width: number, lineHeight = 4) {
      const lines = pdf.splitTextToSize(t, width) as string[];
      for (const line of lines) {
        ensureRoom(lineHeight + 1);
        pdf.text(line, left, y);
        y += lineHeight;
      }
    }
    function rowHeading() {
      ensureRoom(9);
      setBlack();
      pdf.setFont("helvetica", "bold");
      pdf.setFontSize(8);
      pdf.setDrawColor(0, 0, 0);
      pdf.line(left, y, right, y);
      const yy = y + 5.3;
      pdf.text("Codice", 16, yy);
      pdf.text("Descrizione", 42, yy);
      pdf.text("UM", 170, yy);
      pdf.text("TeamSystem", 202, yy, { align: "right" });
      pdf.text("Fisico", 226, yy, { align: "right" });
      pdf.text("Differenza", 253, yy, { align: "right" });
      pdf.text("Valore", 281, yy, { align: "right" });
      y += 8;
      pdf.line(left, y, right, y);
    }
    function summaryLine(label: string, val: string, color: "red" | "green" | "black" = "black") {
      ensureRoom(7);
      setBlack();
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(10);
      pdf.text(label, left + 2, y + 4);
      pdf.setFont("helvetica", "bold");
      if (color === "red") pdf.setTextColor(...RED);
      else if (color === "green") pdf.setTextColor(...GREEN);
      pdf.text(val, 126, y + 4, { align: "right" });
      setBlack();
      y += 7;
    }

    pageHeader();
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(11);
    pdf.text(clean(head.pv || "Punto Vendita"), left, y);
    y += 6;
    pdf.setFontSize(9);
    pdf.setFont("helvetica", "normal");
    pdf.text(`${clean(head.label || "Inventario")}  |  Data: ${clean(head.date)}  |  Operatore: ${clean(head.operatore || "-")}`, left, y);
    y += 6;
    pdf.text(`Formato: ${mode === "synthetic" ? "SINTETICO - SOLO DIFFERENZE" : "COMPLETO - TUTTI GLI ARTICOLI"}`, left, y);
    if (isClosed) {
      y += 5;
      pdf.setFont("helvetica", "bold");
      pdf.text(`Chiuso da: ${clean(data.closure?.closed_by_username || "-")} | Data chiusura: ${formattedClosureDate(data.closure?.closed_at)}`, left, y);
      pdf.setFont("helvetica", "normal");
    }
    y += 6;
    pdf.setFontSize(8);
    pdf.text(`Articoli nel confronto: ${summary.total ?? 0}  |  Righe nel report: ${rows.length}  |  Non contati: ${summary.not_counted ?? 0}  |  Ricontate: ${summary.recounts ?? 0}`, left, y);
    y += 6;
    if ((summary.open_requests ?? 0) > 0) {
      pdf.text(`Nota: ${summary.open_requests} richieste di riconta ancora aperte.`, left, y);
      y += 5;
    }
    writeWrapped("Ammanchi ed eccedenze sono separati. Gli articoli non contati non generano ammanchi automatici. Il valore comprende soltanto le differenze con prezzo disponibile.", right - left);
    y += 3;
    rowHeading();

    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(8);
    for (const r of rows) {
      const desc = `${clean(r.description)}${r.recounted ? " (Ricontato)" : ""}`;
      const wrap = (pdf.splitTextToSize(desc, 121) as string[]).slice(0, 3);
      const height = Math.max(8, wrap.length * 3.8 + 3);
      ensureRoom(height, true);
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(8);
      setBlack();
      pdf.text(clean(r.code).slice(0, 22), 16, y + 5);
      wrap.forEach((line, i) => pdf.text(line, 42, y + 5 + i * 3.8));
      pdf.text(clean(r.um).slice(0, 7), 170, y + 5);
      pdf.text(amount(r.gestionale), 202, y + 5, { align: "right" });
      pdf.text(r.counted ? amount(r.fisico) : "Non contato", 226, y + 5, { align: "right" });
      if (r.difference !== null && r.difference < 0) pdf.setTextColor(...RED);
      else if (r.difference !== null && r.difference > 0) pdf.setTextColor(...GREEN);
      pdf.text(amount(r.difference), 253, y + 5, { align: "right" });
      setBlack();
      if (r.value !== null && r.value < 0) pdf.setTextColor(...RED);
      else if (r.value !== null && r.value > 0) pdf.setTextColor(...GREEN);
      pdf.text(euro(r.value), 281, y + 5, { align: "right" });
      setBlack();
      pdf.setDrawColor(205, 205, 205);
      pdf.setLineWidth(0.15);
      pdf.line(left, y + height, right, y + height);
      y += height;
    }

    // Il riepilogo è SEMPRE in fondo al documento, dopo l'ultima riga articolo.
    // Mantiene gli stessi totali in entrambe le versioni (cambia solo il dettaglio).
    ensureRoom(61);
    y += 6;
    pdf.setDrawColor(0, 0, 0);
    pdf.setLineWidth(0.45);
    pdf.line(left, y, right, y);
    y += 7;
    setBlack();
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(11);
    pdf.text("RIEPILOGO FINALE INVENTARIO", left + 2, y);
    y += 5;
    summaryLine("Totale pezzi mancanti", amount(missingPieces), "red");
    summaryLine("Totale valore mancante", euro(Number(summary.shortage ?? 0)), "red");
    summaryLine("Totale pezzi in eccedenza", amount(extraPieces), "green");
    summaryLine("Totale valore eccedenze", euro(Number(summary.surplus ?? 0)), "green");
    summaryLine("Saldo netto in valore", euro(Number(summary.net ?? 0)), Number(summary.net ?? 0) < 0 ? "red" : Number(summary.net ?? 0) > 0 ? "green" : "black");
    if (missingWithoutPrice > 0) {
      ensureRoom(7);
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(7.5);
      setBlack();
      pdf.text(`Attenzione: ${missingWithoutPrice} articoli con ammanco non valorizzabile (prezzo mancante).`, left + 2, y + 3);
      y += 7;
    }
    footer();

    const bytes = new Uint8Array(pdf.output("arraybuffer"));
    const safeDate = String(head.date || "inventario").replace(/[^0-9-]/g, "");
    return new NextResponse(bytes, {
      status: 200,
      headers: {
        "content-type": "application/pdf",
        "content-disposition": `attachment; filename="report_${mode === "synthetic" ? "sintetico" : "completo"}_${isClosed ? "definitivo" : "provvisorio"}_${safeDate}.pdf"`,
        "cache-control": "no-store, private",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error: unknown) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : "Errore generazione PDF" }, { status: 500 });
  }
}
