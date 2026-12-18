"use client";

import Link from "next/link";
import ClosurePreview from "./ClosurePreview";
import { useEffect, useMemo, useState } from "react";

type Pv = { id: string; code: string; name: string };
type SearchItem = { id: string; code: string; description: string | null; um: string | null };
type SearchCategory = { id: string; name: string };
type Header = { id: string; label: string | null; inventory_date: string; rapid_session_id: string | null };
type Event = {
  id: string;
  kind: "upload" | "check" | "approval";
  type: string;
  timestamp: string;
  date: string;
  operator: string | null;
  header_id: string | null;
  label: string;
  filename?: string;
  row_count?: number;
  items_count?: number;
  scope_type?: string;
  upload_id?: string | null;
  cancelled_at?: string | null;
  cancelled_by_username?: string | null;
  cancellation_reason?: string | null;
};
type InventoryGroup = {
  key: string;
  header: Header | null;
  label: string;
  date: string;
  events: Event[];
  lastTimestamp: number;
};

type Detail = { header: Record<string, any>; rows: Record<string, any>[]; truncated?: boolean };
type TimelineEvent = {
  id: string; kind: "upload" | "check"; type: string; timestamp: string;
  inventory_date: string; operator: string | null; inventory_label: string;
  source_filename: string | null; was_counted: boolean | null;
  qty_inventory: number | null; qty_gestionale: number | null; difference_qty: number | null;
  old_qty: number | null; new_qty: number | null;
  old_qty_gr: number | null; new_qty_gr: number | null;
  old_qty_ml: number | null; new_qty_ml: number | null;
};
type TimelineDetail = {
  item: { id: string; code: string; description: string | null; um: string | null };
  events: TimelineEvent[]; limited: boolean;
};
const timelineTypeLabel = (e: TimelineEvent) => e.kind === "upload"
  ? e.type === "progressivi" ? "Caricamento Progressivi" : "Caricamento Compara"
  : e.type === "initial" ? "Inventario iniziale"
  : e.type === "recount" ? "Riconta"
  : e.type === "verification" ? "Confronto dopo riconta" : "Comparazione";

// Solo gli articoli in pezzi sono confrontabili direttamente tra quantita' fisica e gestionale.
function TimelineGraph({ events }: { events: TimelineEvent[] }) {
  const physical = events.map((e, i) => ({ i, value: e.kind === "check" && e.was_counted === true
    ? (e.type === "recount" ? e.new_qty : e.qty_inventory) : null }))
    .filter((p): p is { i: number; value: number } => p.value !== null);
  const gestionale = events.map((e, i) => ({ i, value: e.qty_gestionale }))
    .filter((p): p is { i: number; value: number } => p.value !== null);
  const values = [...physical, ...gestionale].map((p) => p.value);
  if (!values.length) return <p className="text-sm text-slate-500">Nessun valore numerico disponibile.</p>;
  const min = Math.min(0, ...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const x = (i: number) => 38 + i * (660 / Math.max(1, events.length - 1));
  const y = (value: number) => 202 - (value - min) * 170 / span;
  return <div className="overflow-x-auto rounded-xl border bg-white p-3">
    <div className="mb-2 flex flex-wrap gap-4 text-xs"><span className="text-blue-700">● Giacenza fisica</span><span className="text-emerald-700">● Giacenza TeamSystem</span></div>
    <svg viewBox="0 0 720 240" className="min-w-[420px] w-full" role="img" aria-label="Grafico dei valori registrati per evento, in ordine cronologico">
      {[0, 0.5, 1].map((fraction) => <g key={fraction}>
        <line x1="38" y1={202 - fraction * 170} x2="704" y2={202 - fraction * 170} stroke="#e2e8f0" />
        <text x="33" y={206 - fraction * 170} textAnchor="end" fontSize="11" fill="#64748b">{Math.round((min + fraction * span) * 100) / 100}</text>
      </g>)}
      {physical.length > 1 && <polyline fill="none" stroke="#2563eb" strokeWidth="2.5" points={physical.map((p) => `${x(p.i)},${y(p.value)}`).join(" ")} />}
      {gestionale.length > 1 && <polyline fill="none" stroke="#059669" strokeWidth="2.5" points={gestionale.map((p) => `${x(p.i)},${y(p.value)}`).join(" ")} />}
      {physical.map((p) => <circle key={`p-${p.i}`} cx={x(p.i)} cy={y(p.value)} r="4" fill="#2563eb"><title>{`${formatTime(events[p.i].timestamp)} · fisico ${p.value}`}</title></circle>)}
      {gestionale.map((p) => <circle key={`g-${p.i}`} cx={x(p.i)} cy={y(p.value)} r="4" fill="#059669"><title>{`${formatTime(events[p.i].timestamp)} · TeamSystem ${p.value}`}</title></circle>)}
      <text x="360" y="233" textAnchor="middle" fontSize="11" fill="#64748b">Eventi in ordine cronologico (spaziatura per evento)</text>
    </svg>
    <p className="mt-1 text-xs text-slate-500">Il grafico rappresenta solo le misurazioni registrate; tra due punti non sono noti i movimenti effettivi. Le distanze orizzontali indicano l'ordine degli eventi, non il tempo trascorso.</p>
  </div>;
}

const formatDate = (d: string) => d ? new Date(`${d}T12:00:00`).toLocaleDateString("it-IT") : "—";
const formatTime = (d: string) => d ? new Date(d).toLocaleString("it-IT") : "—";
const numeric = (v: any) => v == null || v === "" ? "—" : Number(v).toLocaleString("it-IT", { maximumFractionDigits: 3 });
const typeLabel = (e: Event) => e.kind === "approval" ? "Aggiornamento inventario approvato" : e.kind === "upload"
  ? e.type === "progressivi" ? "Caricamento Progressivi" : "Caricamento Compara"
  : e.type === "initial" ? (e.upload_id ? "Confronto" : "Inventario iniziale") : e.type === "recount" ? "Riconta" : e.type === "verification" ? "Confronto dopo riconta" : "Comparazione";

export default function StoricoGiacenzeClient() {
  const [pvs, setPvs] = useState<Pv[]>([]);
  const [pvId, setPvId] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [inventoryId, setInventoryId] = useState("");
  const [headers, setHeaders] = useState<Header[]>([]);
  const [closedHeaderIds, setClosedHeaderIds] = useState<string[]>([]);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [events, setEvents] = useState<Event[]>([]);
  const [expandedInventoryKey, setExpandedInventoryKey] = useState<string | null>(null);
  const [limited, setLimited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [detailBusy, setDetailBusy] = useState(false);
  const [selected, setSelected] = useState<Event | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [onlyChanges, setOnlyChanges] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelFeedback, setCancelFeedback] = useState("");
  const [timeline, setTimeline] = useState<TimelineDetail | null>(null);
  const [timelineLoading, setTimelineLoading] = useState(false);
  const [timelineError, setTimelineError] = useState("");
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [categories, setCategories] = useState<SearchCategory[]>([]);
  const [searchCategoryId, setSearchCategoryId] = useState("");
  const [articleQuery, setArticleQuery] = useState("");
  const [articleResults, setArticleResults] = useState<SearchItem[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [articleSearchError, setArticleSearchError] = useState("");
  const [chosenArticle, setChosenArticle] = useState<SearchItem | null>(null);
  const [recountSelectedIds, setRecountSelectedIds] = useState<string[]>([]);
  const [recountSending, setRecountSending] = useState(false);
  const [recountFeedback, setRecountFeedback] = useState("");
  const [recountError, setRecountError] = useState("");

  // Il filtro articolo e' indipendente dal filtro inventario e dal periodo della cronologia operazioni.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch("/api/admin/stock-history/item-search?mode=categories", { cache: "no-store" });
        const json = await res.json();
        if (!res.ok || !json?.ok) throw new Error(json?.error || "Errore caricamento categorie");
        if (alive) setCategories(json.categories ?? []);
      } catch (error: any) {
        if (alive) setArticleSearchError(error?.message || "Errore categorie");
      }
    })();
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (chosenArticle) { setArticleResults([]); setSearchLoading(false); return; }
    const term = articleQuery.trim();
    if (term.length < 2) {
      setArticleResults([]);
      setSearchLoading(false);
      return;
    }
    let alive = true;
    const timer = setTimeout(async () => {
      setSearchLoading(true);
      setArticleSearchError("");
      try {
        const params = new URLSearchParams({ q: term });
        if (searchCategoryId) params.set("category_id", searchCategoryId);
        const res = await fetch(`/api/admin/stock-history/item-search?${params}`, { cache: "no-store" });
        const json = await res.json();
        if (!res.ok || !json?.ok) throw new Error(json?.error || "Errore ricerca articoli");
        if (alive) setArticleResults(json.items ?? []);
      } catch (error: any) {
        if (alive) { setArticleResults([]); setArticleSearchError(error?.message || "Errore ricerca articoli"); }
      } finally { if (alive) setSearchLoading(false); }
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [articleQuery, searchCategoryId, chosenArticle]);

  useEffect(() => {
    setTimelineOpen(false);
    setTimeline(null);
    setChosenArticle(null);
  }, [pvId]);

  async function openTimeline(itemId: string) {
    if (!pvId || !itemId) return;
    setTimelineOpen(true);
    setTimeline(null);
    setTimelineError("");
    setTimelineLoading(true);
    try {
      const params = new URLSearchParams({ pv_id: pvId, item_id: itemId });
      const res = await fetch(`/api/admin/stock-history/item-timeline?${params}`, { cache: "no-store" });
      const json = await res.json();
      if (!res.ok || !json?.ok) throw new Error(json?.error || "Impossibile leggere la cronologia articolo");
      setTimeline({ item: json.item, events: json.events ?? [], limited: Boolean(json.limited) });
    } catch (error: any) {
      setTimelineError(error?.message || "Errore cronologia articolo");
    } finally { setTimelineLoading(false); }
  }


  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch("/api/pvs/list", { cache: "no-store" });
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error || "Errore caricamento punti vendita");
        const list = (json?.rows ?? json?.pvs ?? []) as Pv[];
        if (!Array.isArray(list)) throw new Error("Risposta PV non valida");
        if (alive) { setPvs(list); setPvId(list[0]?.id || ""); }
      } catch (e: any) { if (alive) setError(e?.message || "Errore caricamento PV"); }
    })();
    return () => { alive = false; };
  }, []);

  useEffect(() => { setInventoryId(""); setExpandedInventoryKey(null); }, [pvId, dateFrom, dateTo]);

  useEffect(() => {
    if (!pvId) return;
    let alive = true;
    setBusy(true);
    setError("");
    setSelected(null);
    setDetail(null);
    const params = new URLSearchParams({ pv_id: pvId });
    if (dateFrom) params.set("date_from", dateFrom);
    if (dateTo) params.set("date_to", dateTo);
    if (inventoryId) params.set("inventory_header_id", inventoryId);
    (async () => {
      try {
        const res = await fetch(`/api/admin/stock-history?${params}`, { cache: "no-store" });
        const json = await res.json();
        if (!res.ok || !json?.ok) throw new Error(json?.error || "Impossibile leggere lo storico");
        if (alive) { setEvents(json.events ?? []); setHeaders(json.headers ?? []); setClosedHeaderIds((json.closures ?? []).map((c: { inventory_header_id: string }) => c.inventory_header_id)); setLimited(Boolean(json.limited)); }
      } catch (e: any) { if (alive) { setError(e?.message || "Errore"); setEvents([]); setClosedHeaderIds([]); } }
      finally { if (alive) setBusy(false); }
    })();
    return () => { alive = false; };
  }, [pvId, dateFrom, dateTo, inventoryId, refreshVersion]);

  async function openEvent(event: Event) {
    if (event.kind === "approval") return;
    setSelected(event);
    setDetail(null);
    setDetailError("");
    setOnlyChanges(false);
    setQuery("");
    setDetailBusy(true);
    setRecountSelectedIds([]);
    setRecountFeedback("");
    setRecountError("");
    try {
      const res = await fetch(`/api/admin/stock-history/${event.kind}/${event.id}`, { cache: "no-store" });
      const json = await res.json();
      if (!res.ok || !json?.ok) throw new Error(json?.error || "Impossibile caricare il dettaglio");
      setDetail({ header: json.header, rows: json.rows || [], truncated: json.truncated });
    } catch (e: any) { setDetailError(e?.message || "Errore dettaglio"); }
    finally { setDetailBusy(false); }
  }

  async function cancelCompare() {
    if (!selected || selected.kind !== "check" || !selected.upload_id || selected.cancelled_at || cancelBusy) return;
    const reason = window.prompt(`Motivo dell'annullamento del confronto ${selected.label} (${formatTime(selected.timestamp)}):`);
    if (reason === null) return;
    if (reason.trim().length < 8) { setDetailError("Inserisci una motivazione di almeno 8 caratteri."); return; }
    if (!window.confirm("Confermi l'annullamento? Il confronto resterà nello storico, ma sarà escluso dalle verifiche operative.")) return;
    setCancelBusy(true);setDetailError("");setCancelFeedback("");
    try {
      const res = await fetch("/api/admin/stock-history/cancel-compare", {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({check_id:selected.id,reason:reason.trim()})});
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) throw new Error(json?.error || "Annullamento fallito");
      setSelected(null);setDetail(null);setRefreshVersion(v=>v+1);
      setCancelFeedback("Confronto annullato e conservato nello storico. Puoi ripetere Compara.");
    } catch (e:unknown) { setDetailError(e instanceof Error ? e.message : "Errore annullamento"); }
    finally { setCancelBusy(false); }
  }

  const filteredRows = useMemo(() => (detail?.rows ?? []).filter((row) => {
    const needle = query.trim().toLowerCase();
    if (needle && !`${row.item_code ?? ""} ${row.description ?? ""}`.toLowerCase().includes(needle)) return false;
    if (onlyChanges && selected?.kind === "check") {
      if (selected.type === "recount") {
        return ["qty", "qty_gr", "qty_ml"].some((key) => Number(row[`old_${key}`] ?? 0) !== Number(row[`new_${key}`] ?? 0));
      }
      return row.was_counted === true && row.difference_qty != null && Number(row.difference_qty) !== 0;
    }
    return true;
  }), [detail, query, onlyChanges, selected]);

  // Una comparazione salvata ha un upload_id: non confonderla con il primo inventario.
  const selectedHeaderId = String(selected?.header_id || detail?.header?.inventory_header_id || "");
  const selectedClosed = selectedHeaderId ? closedHeaderIds.includes(selectedHeaderId) : false;
  const latestCompare = events.filter(e => e.header_id===selectedHeaderId && e.kind==="check" && Boolean(e.upload_id) && !e.cancelled_at)
    .sort((a,b)=>new Date(b.timestamp).getTime()-new Date(a.timestamp).getTime())[0];
  const hasRecountAfterCompare = Boolean(latestCompare && events.some(e =>
    e.header_id===selectedHeaderId && e.kind==="check" && e.type==="recount" &&
    new Date(e.timestamp).getTime() > new Date(latestCompare.timestamp).getTime()));
  const canRequestRecount = !selected?.cancelled_at && !selectedClosed && !hasRecountAfterCompare && selected?.kind === "check"
    && Boolean(detail?.header?.upload_id) && selected?.id === latestCompare?.id && Boolean(selectedHeaderId);
  const selectableRows = (detail?.rows ?? []).filter((row) => typeof row.item_id === "string" && /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(row.item_id));
  const selectableIds = Array.from(new Set(selectableRows.map((row) => String(row.item_id))));

  function toggleRecountItem(id: string) {
    setRecountSelectedIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);
    setRecountError("");
    setRecountFeedback("");
  }

  async function sendRecountRequest() {
    if (!selected || !detail || !pvId || !canRequestRecount || recountSelectedIds.length === 0 || recountSending) return;
    if (detail.truncated) { setRecountError("Dettaglio incompleto: impossibile inviare una richiesta."); return; }
    const labels = `${pvName?.code || "PV"} — ${selected.label}`;
    if (!window.confirm(`Confermi la riconta di ${recountSelectedIds.length} articoli per ${labels}?`)) return;
    setRecountSending(true);
    setRecountError("");
    setRecountFeedback("");
    try {
      const res = await fetch("/api/admin/inventory-recount-requests", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ check_id: selected.id, item_ids: recountSelectedIds }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) throw new Error(json?.error || "Invio riconta non riuscito");
      setRecountFeedback(`Richiesta creata (${recountSelectedIds.length} articoli). ID: ${json.request_id}. È disponibile nella pagina Ricontate richieste del PV.`);
      setRecountSelectedIds([]);
    } catch (e: any) {
      setRecountError(e?.message || "Errore creazione riconta");
    } finally { setRecountSending(false); }
  }

  const recountChanges = selected?.type === "recount" && selected.kind === "check" ? (detail?.rows ?? []).filter((row) =>
    ["qty", "qty_gr", "qty_ml"].some((key) => Number(row[`old_${key}`] ?? 0) !== Number(row[`new_${key}`] ?? 0))).length : null;
  // Raggruppiamo per ID inventario, non per data o etichetta: nello stesso giorno
  // possono esistere conteggi distinti con lo stesso nome.
  const inventoryGroups = useMemo<InventoryGroup[]>(() => {
    const byId = new Map(headers.map((h) => [h.id, h]));
    const groups = new Map<string, InventoryGroup>();
    for (const event of events) {
      const key = event.header_id ? `header:${event.header_id}` : `unlinked:${event.kind}:${event.id}`;
      const header = event.header_id ? (byId.get(event.header_id) ?? null) : null;
      const stamp = new Date(event.timestamp).getTime() || 0;
      let group = groups.get(key);
      if (!group) {
        group = {
          key, header, label: header?.label || event.label || "Inventario senza nome",
          date: header?.inventory_date || event.date, events: [], lastTimestamp: stamp,
        };
        groups.set(key, group);
      }
      group.events.push(event);
      group.lastTimestamp = Math.max(group.lastTimestamp, stamp);
    }
    return [...groups.values()]
      .map((group) => ({
        ...group,
        events: [...group.events].sort((a, b) =>
          (new Date(a.timestamp).getTime() || 0) - (new Date(b.timestamp).getTime() || 0)),
      }))
      .sort((a, b) => b.lastTimestamp - a.lastTimestamp);
  }, [events, headers]);

  const pvName = pvs.find((p) => p.id === pvId);

  return (
    <main className="min-h-screen bg-slate-50 p-4 md:p-8">
      <div className="mx-auto max-w-7xl space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div><h1 className="text-2xl font-semibold text-slate-900">Storico Giacenze</h1>
            <p className="mt-1 text-sm text-slate-600">Caricamenti TeamSystem, comparazioni e ricontate: ogni evento resta consultabile.</p></div>
          <Link href="/admin" className="rounded-xl border bg-white px-4 py-2 text-sm hover:bg-slate-100">Torna ad Admin</Link>
        </div>
        <section className="rounded-2xl border bg-white p-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="text-sm font-medium">Punto Vendita
              <select value={pvId} onChange={(e) => setPvId(e.target.value)} className="mt-1 w-full rounded-xl border p-3">
                <option value="">Seleziona PV</option>{pvs.map((pv) => <option key={pv.id} value={pv.id}>{pv.code} — {pv.name}</option>)}
              </select>
            </label>
            <label className="text-sm font-medium">Data da
              <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="mt-1 w-full rounded-xl border p-3" />
            </label>
            <label className="text-sm font-medium">Data a
              <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="mt-1 w-full rounded-xl border p-3" />
            </label>
            <label className="text-sm font-medium">Inventario
              <select value={inventoryId} onChange={(e) => { setInventoryId(e.target.value); setExpandedInventoryKey(null); }} className="mt-1 w-full rounded-xl border p-3">
                <option value="">Tutti gli inventari</option>
                {headers.map((h) => <option key={h.id} value={h.id}>{formatDate(h.inventory_date)} — {h.label || "Senza nome"}</option>)}
              </select>
            </label>
          </div>
          {pvName && <p className="mt-3 text-xs text-slate-500">PV selezionato: {pvName.code} — {pvName.name}</p>}
        </section>
        <section className="rounded-2xl border bg-white p-4 md:p-5">
          <h2 className="font-semibold text-slate-900">Andamento articolo</h2>
          <p className="mt-1 text-sm text-slate-600">Cerca un articolo per codice o descrizione e consulta tutte le rilevazioni storiche del PV selezionato, indipendentemente da inventario e periodo impostati sopra.</p>
          <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-[minmax(180px,1fr)_minmax(260px,2fr)]">
            <label className="text-sm font-medium">Categoria
              <select value={searchCategoryId} onChange={(e) => { setSearchCategoryId(e.target.value); setChosenArticle(null); setArticleResults([]); }} className="mt-1 w-full rounded-xl border p-3">
                <option value="">Tutte le categorie</option>
                {categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
              </select>
            </label>
            <label className="text-sm font-medium">Cerca articolo per codice o descrizione
              <input type="search" value={articleQuery} onChange={(e) => { setArticleQuery(e.target.value); setChosenArticle(null); }} placeholder="Es. 3110 oppure Milioni di diamanti" className="mt-1 w-full rounded-xl border p-3" />
            </label>
          </div>
          {articleSearchError && <p role="alert" className="mt-2 text-sm text-red-700">{articleSearchError}</p>}
          {searchLoading && <p className="mt-2 text-xs text-slate-500">Ricerca articoli in corso…</p>}
          {articleQuery.trim().length === 1 && <p className="mt-2 text-xs text-slate-500">Inserisci almeno 2 caratteri per cercare.</p>}
          {!searchLoading && articleQuery.trim().length >= 2 && articleResults.length === 0 && !articleSearchError && <p className="mt-2 text-xs text-slate-500">Nessun articolo trovato.</p>}
          {articleResults.length > 0 && <div className="mt-2 max-h-56 overflow-y-auto rounded-xl border divide-y">
            {articleResults.map((item) => <button key={item.id} type="button" className="block w-full px-3 py-2 text-left text-sm hover:bg-blue-50 focus:bg-blue-50" onClick={() => { setChosenArticle(item); setArticleResults([]); setArticleQuery(`${item.code} — ${item.description || "Senza descrizione"}`); void openTimeline(item.id); }}>
              <span className="font-semibold">{item.code}</span> <span className="text-slate-600">— {item.description || "Senza descrizione"}</span>
            </button>)}
          </div>}
          {chosenArticle && <p className="mt-2 text-xs text-slate-600">Articolo selezionato: <b>{chosenArticle.code}</b>. La cronologia completa compare qui sotto.</p>}
        </section>
        {cancelFeedback && <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">{cancelFeedback}</div>}
        {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</div>}
        <section className="rounded-2xl border bg-white p-4 md:p-5">
          <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="font-semibold text-slate-900">Inventari e cronologia</h2>
              <p className="mt-1 text-sm text-slate-600">
                {inventoryGroups.length} inventari · {events.length} operazioni. Apri un inventario per consultare i suoi passaggi, dal primo conteggio alle ricontate.
              </p>
            </div>
            {busy && <span className="text-sm text-slate-500">Caricamento…</span>}
          </div>
          {limited && <p className="mb-3 rounded-xl bg-amber-50 p-3 text-sm text-amber-800">Lo storico è parziale: il server limita gli eventi più recenti. Restringi le date per vedere tutte le operazioni dell'inventario interessato.</p>}
          {!busy && !events.length && !error && <p className="py-5 text-sm text-slate-500">Nessuna operazione trovata per questi filtri.</p>}
          <div className="space-y-3">
            {inventoryGroups.map((group) => {
              const expanded = expandedInventoryKey === group.key || (inventoryId === group.header?.id && expandedInventoryKey !== "");
              const recounts = group.events.filter((e) => e.kind === "check" && e.type === "recount").length;
              const uploads = group.events.filter((e) => e.kind === "upload").length;
              const comparisons = group.events.filter((e) => e.kind === "check" && Boolean(e.type !== "recount" && e.type !== "initial")).length;
              const hasRecounts = recounts > 0;
              const hasApprovals = group.events.some((e) => e.kind === "approval");
              const recountEvents = group.events.filter(e=>e.kind === "check" && e.type === "recount");
              const approvalEvents = group.events.filter(e=>e.kind === "approval");
              const lastRecount = recountEvents.length ? recountEvents[recountEvents.length-1].timestamp : "";
              const lastApproval = approvalEvents.length ? approvalEvents[approvalEvents.length-1].timestamp : "";
              const pendingVerification = Boolean(lastRecount && new Date(lastRecount).getTime() > (lastApproval ? new Date(lastApproval).getTime() : 0));
              const isClosed = Boolean(group.header?.id && closedHeaderIds.includes(group.header.id));
              return <article key={group.key} className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
                <button type="button" className={`w-full px-4 py-4 text-left hover:bg-slate-50 ${expanded ? "bg-slate-50" : ""}`}
                  aria-expanded={expanded}
                  onClick={() => setExpandedInventoryKey(expanded ? (inventoryId === group.header?.id ? "" : null) : group.key)}>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-base font-semibold text-slate-900">{group.label}</span>
                        <span aria-hidden="true" className="text-slate-500">{expanded ? "▴" : "▾"}</span>
                      </div>
                      <p className="mt-1 text-xs text-slate-600">{formatDate(group.date)} · Ultima operazione: {formatTime(group.events[group.events.length - 1]?.timestamp || "")}</p>
                      {!group.header && <p className="mt-1 text-xs text-amber-800">Operazione senza inventario identificato: non è stata unita ad altri inventari.</p>}
                    </div>
                    <span className={`rounded-full px-3 py-1 text-xs font-medium ${isClosed ? "bg-slate-900 text-white" : pendingVerification ? "bg-amber-100 text-amber-900" : hasApprovals ? "bg-blue-100 text-blue-900" : hasRecounts ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-700"}`}>
                      {isClosed ? "Chiuso" : pendingVerification ? "In verifica" : hasApprovals ? "Aggiornato" : hasRecounts ? "Ricontato" : "Storico disponibile"}
                    </span>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2 text-xs">
                    <span className="rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-slate-200">{group.events.length} operazioni</span>
                    <span className="rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-slate-200">{uploads} caricamenti</span>
                    <span className="rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-slate-200">{comparisons} verifiche</span>
                    <span className="rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-slate-200">{recounts} ricontate</span>
                  </div>
                </button>
                {expanded && <div className="border-t bg-white p-3 md:p-4">
                  <p className="mb-3 text-xs text-slate-500">Operazioni in ordine cronologico. Seleziona un passaggio per consultare i dettagli e, dove previsto, richiedere una riconta.</p>
                  <ol className="space-y-2">
                    {group.events.map((event, index) => {
                      const active = selected?.id === event.id && selected.kind === event.kind;
                      return <li key={`${event.kind}-${event.id}`} className="flex items-start gap-3">
                        <span className="mt-3 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-slate-100 text-xs font-semibold text-slate-600">{index + 1}</span>
                        <button type="button" disabled={event.kind === "approval"} onClick={() => void openEvent(event)}
                          className={`min-w-0 flex-1 rounded-xl border p-3 text-left hover:bg-blue-50 ${active ? "border-blue-600 bg-blue-50" : "border-slate-200"}`}>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-slate-900">{typeLabel(event)}{event.cancelled_at ? " — ANNULLATO" : ""}</span>
                            <span className="text-xs text-slate-500">{formatTime(event.timestamp)}</span>
                          </div>
                          <p className="mt-1 text-xs text-slate-600">Operatore: {event.operator || "—"}
                            {event.scope_type ? ` · ${event.scope_type === "partial" ? "Parziale" : "Completa"}` : ""}
                            {event.filename ? ` · File: ${event.filename}` : ""}
                            {event.cancelled_at ? ` · Annullato da ${event.cancelled_by_username || "Admin"}: ${event.cancellation_reason || "—"}` : ""}
                             {event.kind === "approval" ? ` · ${event.items_count ?? 0} articoli applicati a inventario e PV-STOCK` : ""}
                          </p>
                          <span className="mt-2 inline-block text-xs font-medium text-blue-700">{event.kind === "approval" ? "Approvazione registrata" : active ? "Dettaglio selezionato ↓" : "Visualizza dettaglio ↓"}</span>
                        </button>
                      </li>;
                    })}
                  </ol>
                  {group.header?.id && <ClosurePreview key={group.header.id} headerId={group.header.id}
                    onApproved={() => setRefreshVersion(x => x + 1)}
                    onClosed={() => {
                      setClosedHeaderIds((previous) => previous.includes(group.header!.id) ? previous : [...previous, group.header!.id]);
                      setRecountSelectedIds([]);
                    }} />}
                  <p className="mt-4 border-t pt-3 text-xs text-slate-500">{isClosed ? "Inventario chiuso definitivamente: ulteriori ricontate non consentite." : "Il report resta provvisorio finche' l'Admin non chiude l'inventario."}</p>
                </div>}
              </article>;
            })}
          </div>
        </section>
        {timelineOpen && <section className="rounded-2xl border border-blue-200 bg-white p-4 md:p-5">
          <div className="mb-3 flex items-start justify-between gap-3">
            <div><h2 className="text-lg font-semibold">Cronologia articolo</h2>
              {timeline && <p className="text-sm text-slate-600">{timeline.item.code} — {timeline.item.description || "Senza descrizione"}</p>}
              <p className="text-xs text-slate-500">Tutti gli eventi registrati per questo articolo nel PV selezionato, anche in inventari di date diverse.</p>
            </div>
            <button type="button" className="rounded-xl border px-3 py-2 text-sm" onClick={() => {setTimelineOpen(false); setTimeline(null);}}>Chiudi</button>
          </div>
          {timelineLoading && <p className="text-sm text-slate-600">Caricamento cronologia…</p>}
          {timelineError && <p role="alert" className="text-sm text-red-700">{timelineError}</p>}
          {timeline && <div className="space-y-4">
            {timeline.limited && <p className="text-sm text-amber-800">Cronologia parziale: raggiunto il limite di 2.000 righe per tipologia nell'archivio.</p>}
            {timeline.events.length === 0 ? <p className="text-sm text-slate-600">Nessun evento storico trovato per questo articolo.</p> : <>
              {String(timeline.item.um || "PZ").trim().toUpperCase() === "PZ"
                ? <TimelineGraph events={timeline.events}/>
                : <p className="rounded-xl border bg-slate-50 p-3 text-sm text-slate-600">Grafico non visualizzato: per gli articoli in {timeline.item.um || "unità non specificata"} i valori fisici e gestionali possono usare unità diverse. La cronologia sottostante resta consultabile.</p>}
              <div className="space-y-2">
                {timeline.events.map((event) => <div key={event.id} className="rounded-xl border bg-slate-50 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium">{timelineTypeLabel(event)}</span>
                    <span className="text-xs text-slate-500">{formatTime(event.timestamp)}</span>
                  </div>
                  <p className="mt-1 text-xs text-slate-500">{event.inventory_label} · Data inventario {formatDate(event.inventory_date)} · Operatore {event.operator || "—"}</p>
                  <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-sm">
                    {event.type === "recount" ? <>
                      <span>Prima PZ: <b>{numeric(event.old_qty)}</b></span><span>Ricontata PZ: <b>{numeric(event.new_qty)}</b></span>
                      <span>Prima GR: <b>{numeric(event.old_qty_gr)}</b></span><span>Ricontata GR: <b>{numeric(event.new_qty_gr)}</b></span>
                      <span>Prima ML: <b>{numeric(event.old_qty_ml)}</b></span><span>Ricontata ML: <b>{numeric(event.new_qty_ml)}</b></span>
                    </> : <>
                      {event.was_counted === true && <span>Fisico: <b>{numeric(event.qty_inventory)}</b></span>}
                      {event.was_counted === false && <span>Articolo non contato</span>}
                      {event.qty_gestionale !== null && <span>TeamSystem: <b>{numeric(event.qty_gestionale)}</b></span>}
                      {event.difference_qty !== null && <span>Differenza: <b>{numeric(event.difference_qty)}</b></span>}
                    </>}
                  </div>
                  {event.source_filename && <p className="mt-1 text-xs text-slate-500">File: {event.source_filename}</p>}
                </div>)}
              </div>
            </>}
          </div>}
        </section>}
        {selected && <section className="rounded-2xl border bg-white p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div><h2 className="font-semibold">Dettaglio: {typeLabel(selected)}</h2><p className="text-xs text-slate-500">{selected.label} · {formatTime(selected.timestamp)}</p></div>
            <button type="button" className="rounded-xl border px-3 py-2 text-sm" onClick={() => { setSelected(null); setDetail(null); }}>Chiudi dettaglio</button>
          </div>
          {selected.kind === "check" && Boolean(selected.upload_id) && !selected.cancelled_at && !selectedClosed &&
            <button type="button" disabled={cancelBusy} onClick={() => void cancelCompare()}
              className="mb-3 rounded-xl border border-red-300 px-3 py-2 text-sm text-red-800 disabled:opacity-50">{cancelBusy ? "Annullamento..." : "Annulla questo confronto"}</button>}
          {selected.cancelled_at && <p className="mb-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">Confronto annullato da {selected.cancelled_by_username || "Admin"}. Motivo: {selected.cancellation_reason || "—"}</p>}
          {detailBusy && <p className="text-sm text-slate-500">Caricamento dettaglio…</p>}
          {detailError && <p role="alert" className="text-sm text-red-700">{detailError}</p>}
          {detail && <>
            <div className="mb-3 flex flex-wrap gap-3 text-sm text-slate-700">
              <span>Righe: <b>{detail.rows.length}</b></span>
              {recountChanges != null && <span>Articoli modificati: <b>{recountChanges}</b></span>}
              {selected.kind === "check" && selected.type !== "recount" && <span>Non contati: <b>{detail.rows.filter((r) => r.was_counted === false).length}</b></span>}
              {detail.truncated && <span className="text-amber-800">Dettaglio troncato a 12.000 righe</span>}
            </div>
            <div className="mb-3 flex flex-wrap items-center gap-3">
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Cerca codice o descrizione" className="w-full max-w-sm rounded-xl border px-3 py-2 text-sm" />
              {selected.kind === "check" && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={onlyChanges} onChange={(e) => setOnlyChanges(e.target.checked)} /> Solo differenze / modifiche</label>}
            </div>
            {selectedClosed && <div className="mb-3 rounded-xl border border-slate-300 bg-slate-50 p-3 text-sm text-slate-700">Inventario chiuso definitivamente: non puoi inviare nuove richieste di riconta.</div>}
             {!selectedClosed && hasRecountAfterCompare && <div className="mb-3 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">Riconta ricevuta: carica un nuovo file TeamSystem per questo inventario prima di richiedere un'altra riconta o approvare.</div>}
             {!selectedClosed && !hasRecountAfterCompare && latestCompare && selected?.kind === "check" && selected?.id !== latestCompare.id && selected.upload_id && <div className="mb-3 rounded-xl border bg-slate-50 p-3 text-sm text-slate-700">Per richiedere un'altra riconta, apri l'ultimo confronto TeamSystem.</div>}
             {canRequestRecount && <div className="mb-3 rounded-xl border border-blue-200 bg-blue-50 p-3 space-y-3">
              <div><h3 className="font-semibold text-sm text-slate-900">Riconta guidata dall'Admin</h3>
                <p className="text-xs text-slate-600 mt-1">Seleziona anche articoli senza differenze. Soltanto quelli selezionati saranno richiesti al PV; questa operazione non modifica le giacenze.</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className="rounded-lg border bg-white px-3 py-2 text-xs hover:bg-slate-50" onClick={() => setRecountSelectedIds(selectableIds)} disabled={recountSending || Boolean(detail.truncated)}>Seleziona tutti ({selectableIds.length})</button>
                <button type="button" className="rounded-lg border bg-white px-3 py-2 text-xs hover:bg-slate-50" onClick={() => setRecountSelectedIds([])} disabled={recountSending}>Deseleziona</button>
                <span className="text-sm font-medium">{recountSelectedIds.length} selezionati</span>
                <button type="button" className="ml-auto rounded-lg bg-slate-900 px-4 py-2 text-sm text-white disabled:opacity-50" onClick={sendRecountRequest} disabled={recountSending || !recountSelectedIds.length || Boolean(detail.truncated)}>{recountSending ? "Invio..." : "Richiedi riconta al PV"}</button>
              </div>
              {detail.truncated && <p className="text-xs text-amber-800">Il dettaglio è troncato: invio disabilitato.</p>}
              {recountError && <p role="alert" className="text-sm text-red-700">{recountError}</p>}
              {recountFeedback && <p role="status" className="text-sm text-green-800">{recountFeedback}</p>}
            </div>}
            <div className="max-h-[70vh] overflow-auto rounded-xl border">
              <table className="min-w-full text-left text-sm"><thead className="sticky top-0 bg-slate-100 text-slate-700"><tr>
                {canRequestRecount && <th className="p-3 text-center">Riconta</th>}<th className="whitespace-nowrap p-3">Codice</th><th className="min-w-52 p-3">Descrizione</th>
                {selected.kind === "upload" ? <><th className="p-3 text-right">Qtà gestionale</th><th className="p-3 text-right">Carico</th><th className="p-3 text-right">Scarico</th></> :
                  selected.type === "recount" ? <><th className="p-3 text-right">Prima PZ</th><th className="p-3 text-right">Ricontata PZ</th><th className="p-3 text-right">Prima GR</th><th className="p-3 text-right">Ricontata GR</th><th className="p-3 text-right">Prima ML</th><th className="p-3 text-right">Ricontata ML</th></> :
                  <><th className="p-3 text-center">Cont.</th><th className="p-3 text-right">Qtà fisica</th><th className="p-3 text-right">Qtà gestionale</th><th className="p-3 text-right">Differenza</th><th className="p-3 text-right">Valore €</th></>}
              </tr></thead><tbody className="divide-y">
                {filteredRows.map((row, i) => <tr key={String(row.id || i)} className="hover:bg-slate-50">{canRequestRecount && <td className="p-3 text-center"><input type="checkbox" aria-label={`Richiedi riconta per ${row.item_code || "articolo"}`} checked={recountSelectedIds.includes(String(row.item_id))} disabled={!row.item_id || recountSending || Boolean(detail.truncated)} onChange={() => toggleRecountItem(String(row.item_id))} /></td>}<td className="p-3 font-medium">{row.item_code || "—"}</td><td className="p-3">{row.description || "—"}{row.item_id && <button type="button" className="ml-3 whitespace-nowrap rounded-lg border border-blue-200 px-2 py-1 text-xs text-blue-700 hover:bg-blue-50" onClick={() => openTimeline(String(row.item_id))}>Cronologia</button>}</td>
                  {selected.kind === "upload" ? <><td className="p-3 text-right">{numeric(row.qty_gestionale)}</td><td className="p-3 text-right">{numeric(row.tot_carico_qta1)}</td><td className="p-3 text-right">{numeric(row.tot_scarico_qta1)}</td></> :
                    selected.type === "recount" ? <><td className="p-3 text-right">{numeric(row.old_qty)}</td><td className="p-3 text-right">{numeric(row.new_qty)}</td><td className="p-3 text-right">{numeric(row.old_qty_gr)}</td><td className="p-3 text-right">{numeric(row.new_qty_gr)}</td><td className="p-3 text-right">{numeric(row.old_qty_ml)}</td><td className="p-3 text-right">{numeric(row.new_qty_ml)}</td></> :
                    <><td className="p-3 text-center">{row.was_counted ? "Sì" : "No"}</td><td className="p-3 text-right">{row.was_counted ? numeric(row.qty_inventory) : "—"}</td><td className="p-3 text-right">{numeric(row.qty_gestionale)}</td><td className="p-3 text-right">{numeric(row.difference_qty)}</td><td className="p-3 text-right">{numeric(row.difference_value_eur)}</td></>}
                </tr>)}
              </tbody></table>
            </div>
            <p className="mt-2 text-xs text-slate-500">Righe visualizzate: {filteredRows.length}. Gli articoli non contati non vengono considerati differenze inventariali.</p>
          </>}
        </section>}
      </div>
    </main>
  );
}
