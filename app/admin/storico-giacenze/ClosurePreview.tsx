"use client";

import { useState } from "react";

type ReportRow = {
  item_id: string | null;
  code: string;
  description: string;
  um: string;
  gestionale: number | null;
  fisico: number | null;
  counted: boolean;
  recounted: boolean;
  price: number | null;
  difference: number | null;
  value: number | null;
  comparable: boolean;
  original_fisico?: number | null;
  original_gestionale?: number | null;
  adjustment?: { id: number; reason: string; changed_by_username: string; changed_at: string };
};
type Preview = {
  ok: true;
  available: boolean;
  closed?: boolean;
  closure?: { closed_by_username: string; closed_at: string };
  reason?: string;
  header?: { label: string | null; date: string; operatore: string | null; pv: string };
  baseline?: { timestamp: string; check_id: string };
  warnings?: string[];
  summary?: {
    total: number;
    not_counted: number;
    not_comparable: number;
    unpriced: number;
    recounts: number;
    open_requests: number;
    pending_approval?: number;
    comparison_required?: boolean;
    shortage: number;
    surplus: number;
    net: number;
  };
  rows?: ReportRow[];
  adjustments_revision?: number;
};
const number = (v: number | null) => v == null ? "—" : v.toLocaleString("it-IT", { maximumFractionDigits: 3 });
const money = (v: number) => v.toLocaleString("it-IT", { style: "currency", currency: "EUR" });
const date = (v: string) => new Date(v).toLocaleString("it-IT");

export default function ClosurePreview({ headerId, onClosed, onApproved }: { headerId: string; onClosed?: () => void; onApproved?: () => void }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState(false);
  const [approving, setApproving] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [pdfBusy, setPdfBusy] = useState<"synthetic" | "full" | null>(null);
  const [error, setError] = useState("");
  const [onlyDifferences, setOnlyDifferences] = useState(false);
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<ReportRow | null>(null);
  const [teamsystemEdit, setTeamsystemEdit] = useState("");
  const [adjustReason, setAdjustReason] = useState("");
  const [adjustBusy, setAdjustBusy] = useState(false);

  function startAdjustment(row: ReportRow) {
    setEditing(row);
    setTeamsystemEdit(row.gestionale == null ? "0" : String(row.gestionale));
    setAdjustReason("");
    setError("");
  }
  async function saveAdjustment() {
    if (!editing?.item_id || !preview?.baseline?.check_id || !preview.available || preview.closed) return;
    const teamsystem = Number(teamsystemEdit.replace(",","."));
    if (!teamsystemEdit.trim() || !Number.isFinite(teamsystem) ||
      teamsystem < 0 || teamsystem > 1e9 ||
      Math.round(teamsystem*1000)/1000 !== teamsystem) {
      setError("Inserisci quantita' valide, non negative (massimo 3 decimali)."); return;
    }
    if (teamsystem === editing.gestionale) { setError("La quantita TeamSystem non e cambiata."); return; }
    const reason = adjustReason.trim();
    if (reason.length < 8 || reason.length > 1000) {
      setError("La motivazione deve contenere da 8 a 1000 caratteri."); return;
    }
    setAdjustBusy(true);setError("");
    try {
      const res = await fetch("/api/admin/stock-history/adjust", {
        method:"POST", headers:{"content-type":"application/json"},
        body: JSON.stringify({ inventory_header_id:headerId, item_id:editing.item_id,
          teamsystem_qty:teamsystem, reason,
          expected_revision:preview.adjustments_revision ?? 0 })
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) throw new Error(json?.error || "Rettifica non salvata");
      setEditing(null);
      await load();
      setFeedback("Rettifica salvata nello storico. Anteprima aggiornata.");
    } catch (e:unknown) { setError(e instanceof Error ? e.message : "Errore rettifica"); }
    finally { setAdjustBusy(false); }
  }

  async function load() {
    if (busy || closing) return;
    setBusy(true);
    setError("");
    setFeedback("");
    setPreview(null);
    try {
      const params = new URLSearchParams({ inventory_header_id: headerId });
      const res = await fetch(`/api/admin/stock-history/closure-preview?${params}`, { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) throw new Error(json?.error || "Impossibile calcolare il report");
      setPreview(json as Preview);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Errore caricamento report");
    } finally { setBusy(false); }
  }

  async function approveInventory() {
    if (!preview?.baseline?.check_id || !preview.summary?.pending_approval || preview.summary?.comparison_required || approving || busy) return;
    if (!window.confirm("Approvi le quantità dell'ultima riconta dopo il nuovo confronto TeamSystem? Questa operazione aggiorna inventario e PV-STOCK.")) return;
    setApproving(true); setError(""); setFeedback("");
    try {
      const response = await fetch("/api/admin/stock-history/approve-recounts", {
        method: "POST", headers: { "content-type":"application/json" },
        body: JSON.stringify({ inventory_header_id: headerId, check_id: preview.baseline.check_id }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok) throw new Error(result?.error || "Approvazione fallita");
      setFeedback(`${result.result?.approved_items || 0} articoli approvati e applicati all'inventario.`);
      const params = new URLSearchParams({inventory_header_id:headerId});
      const res = await fetch(`/api/admin/stock-history/closure-preview?${params}`,{cache:"no-store"});
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) throw new Error("Aggiornamento riuscito, ma impossibile ricaricare il riepilogo");
      setPreview(json as Preview);
      onApproved?.();
    } catch (e:unknown) { setError(e instanceof Error ? e.message : "Errore approvazione"); }
    finally { setApproving(false); }
  }

  async function closeInventory() {
    if (!preview?.available || preview.closed || closing || !preview.summary) return;
    if ((preview.summary.pending_approval ?? 0) > 0) {
      setError("Approva prima le ricontate dopo il nuovo confronto TeamSystem.");
      return;
    }
    if (preview.summary.open_requests > 0) {
      setError("Completa o annulla prima tutte le richieste di riconta aperte.");
      return;
    }
    if (!window.confirm("Confermi la CHIUSURA DEFINITIVA di questo inventario? Le quantita' e il report saranno congelati. Non sara' piu' possibile richiedere nuove ricontate per questo inventario.")) return;
    setClosing(true);
    setError("");
    try {
      const res = await fetch("/api/admin/stock-history/closure-preview/close", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ inventory_header_id: headerId }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) throw new Error(json?.error || "Chiusura non riuscita");
      const p = new URLSearchParams({ inventory_header_id: headerId });
      const refresh = await fetch(`/api/admin/stock-history/closure-preview?${p}`, { cache: "no-store" });
      const fresh = await refresh.json().catch(() => null);
      if (!refresh.ok || !fresh?.ok) throw new Error("Inventario chiuso, ma impossibile aggiornare la schermata. Ricarica la pagina.");
      setPreview(fresh as Preview);
      if (fresh.closed === true) onClosed?.();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Errore chiusura");
    } finally { setClosing(false); }
  }

  function closePreview() {
    setPreview(null);
    setError("");
    setSearch("");
    setOnlyDifferences(false);
    setEditing(null);
  }

  async function downloadPdf(mode: "synthetic" | "full") {
    if (!preview?.available || pdfBusy) return;
    setPdfBusy(mode);
    setError("");
    try {
      const params = new URLSearchParams({ inventory_header_id: headerId, mode });
      const res = await fetch(`/api/admin/stock-history/closure-preview/pdf?${params}`, { cache: "no-store" });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || "Impossibile scaricare il PDF");
      }
      const blob = await res.blob();
      if (!blob.size) throw new Error("Il PDF ricevuto è vuoto");
      const objectUrl = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = `report_${mode === "synthetic" ? "sintetico" : "completo"}_${preview.closed ? "definitivo" : "provvisorio"}_${(preview.header?.date || "inventario").replace(/[^0-9-]/g, "")}_${headerId.slice(0, 8)}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => window.URL.revokeObjectURL(objectUrl), 30000);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Errore scaricamento PDF");
    } finally { setPdfBusy(null); }
  }

  const rows = (preview?.rows || []).filter(r => {
    if (onlyDifferences && (r.difference == null || r.difference === 0)) return false;
    return `${r.code} ${r.description}`.toLowerCase().includes(search.trim().toLowerCase());
  });
  const summary = preview?.summary;
  return <section className="mt-4 rounded-xl border border-blue-200 bg-blue-50/40 p-3 md:p-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h3 className="font-semibold text-slate-900">{preview?.closed ? "Report definitivo dell’inventario" : "Anteprima report di chiusura"}</h3>
        <p className="mt-1 text-xs text-slate-600">{preview?.closed ? "Risultati approvati e congelati alla chiusura. PDF sintetico e completo definitivi." : "Calcolo provvisorio, senza chiudere l'inventario e senza salvare modifiche."}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {preview?.available && <>
          <button type="button" className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm text-slate-800 hover:bg-slate-100 disabled:opacity-50" onClick={() => void downloadPdf("synthetic")} disabled={busy || Boolean(pdfBusy)}>
            {pdfBusy === "synthetic" ? "Preparazione…" : "PDF sintetico"}
          </button>
          <button type="button" className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm text-slate-800 hover:bg-slate-100 disabled:opacity-50" onClick={() => void downloadPdf("full")} disabled={busy || Boolean(pdfBusy)}>
            {pdfBusy === "full" ? "Preparazione…" : "PDF completo"}
          </button>
        </>}
        {preview?.available && !preview.closed && (preview.summary?.pending_approval ?? 0) > 0 &&
          <button type="button" className="rounded-xl bg-blue-800 px-4 py-2 text-sm text-white disabled:opacity-50"
            disabled={busy || approving || closing || Boolean(preview.summary?.comparison_required) || (preview.summary?.open_requests ?? 0)>0}
            onClick={() => void approveInventory()}> {approving ? "Approvazione..." : "Approva aggiornamento inventario"} </button>}
        {preview?.available && !preview.closed && <button type="button" className="rounded-xl bg-emerald-800 px-4 py-2 text-sm text-white disabled:opacity-50" onClick={() => void closeInventory()} disabled={busy || closing || Boolean(pdfBusy) || (preview.summary?.open_requests ?? 0) > 0 || (preview.summary?.pending_approval ?? 0) > 0} title={(preview.summary?.open_requests ?? 0) > 0 ? "Ci sono ricontate aperte" : "Registra la chiusura definitiva"}>{closing ? "Chiusura in corso…" : "Chiudi inventario definitivamente"}</button>}
        {preview && <button type="button" className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm text-slate-800 hover:bg-slate-100" onClick={closePreview} disabled={busy || Boolean(pdfBusy)}>{preview.closed ? "Chiudi report" : "Chiudi anteprima"}</button>}
        {!preview?.closed && <button type="button" className="rounded-xl bg-slate-900 px-4 py-2 text-sm text-white disabled:opacity-50" onClick={() => void load()} disabled={busy || closing || Boolean(pdfBusy)}>
          {busy ? "Calcolo in corso…" : preview ? "Ricalcola anteprima" : "Genera anteprima"}
        </button>}
      </div>
    </div>
    {feedback && <p role="status" className="mt-3 text-sm text-green-800">{feedback}</p>}
    {preview?.available && !preview.closed && (preview.summary?.pending_approval ?? 0)>0 &&
       <p className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
         {preview.summary?.comparison_required
           ? "Ricontate ricevute: carica un NUOVO file TeamSystem per questo inventario, poi torna qui per approvare."
           : "Nuovo confronto disponibile. Verifica le differenze e premi Approva aggiornamento inventario. Puoi ancora richiedere altre ricontate prima di approvare."}
       </p>}
    {error && <p role="alert" className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
    {preview?.available === false && <p className="mt-3 text-sm text-amber-900">{preview.reason}</p>}
    {preview?.available && summary && <div className="mt-4 space-y-3">
      {preview.closed && <p className="rounded-lg border border-emerald-200 bg-white p-3 text-sm text-emerald-800"><strong>Inventario chiuso definitivamente</strong> · {preview.closure?.closed_by_username || "Admin"} · {preview.closure?.closed_at ? date(preview.closure.closed_at) : ""}. I PDF disponibili ora sono definitivi.</p>}
      <div className="text-xs text-slate-600">{preview.header?.pv} · {preview.header?.label} · Inventario {preview.header?.date}
        {preview.baseline?.timestamp ? ` · Ultimo confronto ${date(preview.baseline.timestamp)}` : ""}
      </div>
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <div className="rounded-xl border bg-white p-3"><p className="text-xs text-slate-600">Ammanchi valorizzati</p><p className="mt-1 text-lg font-bold text-red-700">{money(summary.shortage)}</p></div>
        <div className="rounded-xl border bg-white p-3"><p className="text-xs text-slate-600">Eccedenze valorizzate</p><p className="mt-1 text-lg font-bold text-emerald-700">{money(summary.surplus)}</p></div>
        <div className="rounded-xl border bg-white p-3"><p className="text-xs text-slate-600">Saldo netto valorizzato</p><p className="mt-1 text-lg font-bold">{money(summary.net)}</p></div>
        <div className="rounded-xl border bg-white p-3"><p className="text-xs text-slate-600">Articoli non contati</p><p className="mt-1 text-lg font-bold text-amber-800">{summary.not_counted}</p></div>
      </div>
      {(summary.not_comparable > 0 || summary.unpriced > 0 || summary.open_requests > 0) &&
        <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          Attenzione: {summary.not_comparable} articoli non confrontabili, {summary.unpriced} differenze senza prezzo e {summary.open_requests} richieste di riconta aperte.
          I totali in euro comprendono solo le righe valorizzabili.{preview.closed ? " Le altre righe restano escluse dalla valorizzazione del report definitivo approvato." : " Il riepilogo è ancora provvisorio."}
        </p>}
      {preview.warnings?.filter(warning => !preview.closed || !/anteprima provvisoria|calcolo provvisorio|report provvisorio/i.test(warning)).map((warning, index) => <p key={index} className="text-xs text-slate-600">{warning}</p>)}
      <div className="flex flex-wrap items-center gap-3">
        <input aria-label="Cerca articolo nel report" className="min-w-0 flex-1 rounded-lg border bg-white px-3 py-2 text-sm" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Cerca articolo" />
        <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={onlyDifferences} onChange={(e) => setOnlyDifferences(e.target.checked)} /> Solo differenze</label>
      </div>
      <div className="max-h-[65vh] overflow-auto rounded-xl border bg-white">
        <table className="min-w-full text-left text-xs md:text-sm">
          <thead className="sticky top-0 bg-slate-100"><tr>
            <th className="p-2">Codice</th><th className="min-w-44 p-2">Articolo</th><th className="p-2">UM</th>
            <th className="p-2 text-right">TeamSystem</th><th className="p-2 text-right">Fisico finale</th>
            <th className="p-2 text-right">Differenza</th><th className="p-2 text-right">Valore €</th><th className="p-2">Rettifica</th>
          </tr></thead>
          <tbody className="divide-y">{rows.map((r, i) => <tr key={`${r.item_id || r.code}-${i}`}>
            <td className="p-2 font-semibold">{r.code}</td><td className="p-2">{r.description}{r.recounted && <span className="ml-1 text-xs text-blue-700">· Ricontato</span>}</td>
            <td className="p-2">{r.um}</td><td className="p-2 text-right">{number(r.gestionale)}</td>
            <td className="p-2 text-right">{r.counted ? number(r.fisico) : <span className="text-amber-700">Non contato</span>}</td>
            <td className="p-2 text-right">{number(r.difference)}</td>
            <td className="p-2 text-right">{r.value === null ? "—" : money(r.value)}</td>
             <td className="p-2 min-w-36">{r.adjustment && <div className="text-xs text-indigo-800" title={`TeamSystem originale del confronto: ${number(r.original_gestionale ?? null)}`}>
               TeamSystem rettificato da {r.adjustment.changed_by_username}<div>{r.adjustment.reason}</div></div>}
               {!preview.closed && r.item_id && String(r.um).toUpperCase() === "PZ" && r.gestionale !== null &&
                 (summary.open_requests ?? 0) === 0 && (summary.pending_approval ?? 0) === 0 &&
                 <button type="button" className="mt-1 rounded-lg border border-blue-500 bg-white px-2 py-1 text-xs text-blue-800 hover:bg-blue-50" onClick={() => startAdjustment(r)} disabled={busy || closing || adjustBusy}>Rettifica TeamSystem</button>}
             </td>
          </tr>)}</tbody>
        </table>
      </div>
       {editing && !preview.closed && <div className="rounded-xl border border-blue-300 bg-white p-4 space-y-3" role="dialog" aria-label="Rettifica TeamSystem">
         <h4 className="font-semibold">Rettifica TeamSystem: {editing.code} — {editing.description}</h4>
         <p className="text-xs text-slate-600">Correggi solo la quantita TeamSystem utilizzata nel confronto. Il fisico resta invariato e si corregge esclusivamente tramite riconta. Il file originale TeamSystem non viene alterato.</p>
         <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
           <div className="block text-sm rounded-lg border bg-slate-50 p-2">Fisico finale (non modificabile)<div className="mt-1 font-semibold">{number(editing.fisico)}</div><p className="mt-1 text-xs text-slate-600">Per correggere il fisico utilizza la riconta.</p></div>
           <label className="block text-sm">TeamSystem (attuale: {number(editing.gestionale)})<input type="text" inputMode="decimal" className="mt-1 w-full rounded-lg border p-2" value={teamsystemEdit} onChange={e => setTeamsystemEdit(e.target.value)} disabled={adjustBusy}/></label>
         </div>
         <p className="text-sm">Nuova differenza: <strong>{editing.counted && editing.fisico !== null && editing.gestionale !== null && teamsystemEdit.trim() && Number.isFinite(Number(teamsystemEdit.replace(",","."))) ? number(editing.fisico - Number(teamsystemEdit.replace(",","."))) : "—"}</strong></p>
         <label className="block text-sm">Motivazione obbligatoria<textarea className="mt-1 w-full rounded-lg border p-2" rows={2} maxLength={1000} value={adjustReason} onChange={e => setAdjustReason(e.target.value)} placeholder="Descrivi la causa della rettifica" disabled={adjustBusy}/></label>
         <div className="flex gap-2"><button type="button" className="rounded-lg bg-blue-800 px-3 py-2 text-sm text-white disabled:opacity-50" onClick={() => void saveAdjustment()} disabled={adjustBusy}>{adjustBusy ? "Salvataggio…" : "Salva rettifica"}</button>
           <button type="button" className="rounded-lg border px-3 py-2 text-sm" onClick={() => setEditing(null)} disabled={adjustBusy}>Annulla</button></div>
       </div>}
      <p className="text-xs text-slate-600">Righe visualizzate: {rows.length} di {summary.total}. {preview.closed ? "Report definitivo congelato alla chiusura." : "Report provvisorio: l'Admin puo' chiudere questo inventario."}</p>
    </div>}
  </section>;
}
