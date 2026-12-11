"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";

type Pv = { id: string; code: string; name: string };
type SearchItem = { id: string; code: string; description: string | null; um: string | null };
type SearchCategory = { id: string; name: string };
type Header = { id: string; label: string | null; inventory_date: string; rapid_session_id: string | null };
type Event = {
  id: string;
  kind: "upload" | "check";
  type: string;
  timestamp: string;
  date: string;
  operator: string | null;
  header_id: string | null;
  label: string;
  filename?: string;
  row_count?: number;
  scope_type?: string;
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
  : e.type === "verification" ? "Verifica" : "Comparazione";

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
const typeLabel = (e: Event) => e.kind === "upload"
  ? e.type === "progressivi" ? "Caricamento Progressivi" : "Caricamento Compara"
  : e.type === "initial" ? "Inventario iniziale" : e.type === "recount" ? "Riconta" : e.type === "verification" ? "Verifica" : "Comparazione";

export default function StoricoGiacenzeClient() {
  const [pvs, setPvs] = useState<Pv[]>([]);
  const [pvId, setPvId] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [inventoryId, setInventoryId] = useState("");
  const [headers, setHeaders] = useState<Header[]>([]);
  const [events, setEvents] = useState<Event[]>([]);
  const [limited, setLimited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [detailBusy, setDetailBusy] = useState(false);
  const [selected, setSelected] = useState<Event | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [onlyChanges, setOnlyChanges] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [detailError, setDetailError] = useState("");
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

  useEffect(() => { setInventoryId(""); }, [pvId, dateFrom, dateTo]);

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
        if (alive) { setEvents(json.events ?? []); setHeaders(json.headers ?? []); setLimited(Boolean(json.limited)); }
      } catch (e: any) { if (alive) { setError(e?.message || "Errore"); setEvents([]); } }
      finally { if (alive) setBusy(false); }
    })();
    return () => { alive = false; };
  }, [pvId, dateFrom, dateTo, inventoryId]);

  async function openEvent(event: Event) {
    setSelected(event);
    setDetail(null);
    setDetailError("");
    setOnlyChanges(false);
    setQuery("");
    setDetailBusy(true);
    try {
      const res = await fetch(`/api/admin/stock-history/${event.kind}/${event.id}`, { cache: "no-store" });
      const json = await res.json();
      if (!res.ok || !json?.ok) throw new Error(json?.error || "Impossibile caricare il dettaglio");
      setDetail({ header: json.header, rows: json.rows || [], truncated: json.truncated });
    } catch (e: any) { setDetailError(e?.message || "Errore dettaglio"); }
    finally { setDetailBusy(false); }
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

  const recountChanges = selected?.type === "recount" && selected.kind === "check" ? (detail?.rows ?? []).filter((row) =>
    ["qty", "qty_gr", "qty_ml"].some((key) => Number(row[`old_${key}`] ?? 0) !== Number(row[`new_${key}`] ?? 0))).length : null;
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
              <select value={inventoryId} onChange={(e) => setInventoryId(e.target.value)} className="mt-1 w-full rounded-xl border p-3">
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
        {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</div>}
        <section className="rounded-2xl border bg-white p-4">
          <div className="mb-3 flex items-center justify-between gap-3"><h2 className="font-semibold">Cronologia operazioni ({events.length})</h2>{busy && <span className="text-sm text-slate-500">Caricamento…</span>}</div>
          {limited && <p className="mb-3 text-sm text-amber-800">Risultati limitati alle 150 operazioni più recenti per tipologia e ai 400 inventari più recenti. Restringi le date per vedere eventi meno recenti.</p>}
          {!busy && !events.length && !error && <p className="py-5 text-sm text-slate-500">Nessuna operazione trovata per questi filtri.</p>}
          <div className="space-y-2">
            {events.map((event) => <button key={`${event.kind}-${event.id}`} type="button" onClick={() => openEvent(event)}
              className={`w-full rounded-xl border p-3 text-left hover:bg-slate-50 ${selected?.id === event.id && selected.kind === event.kind ? "border-slate-900 bg-slate-50" : ""}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div><span className="font-semibold">{typeLabel(event)}</span><span className="ml-2 text-sm text-slate-600">{event.label}</span></div>
                <span className="text-xs text-slate-500">{formatTime(event.timestamp)}</span>
              </div>
              <div className="mt-1 text-xs text-slate-500">Data inventario: {formatDate(event.date)} · Operatore: {event.operator || "—"}
                {event.scope_type ? ` · ${event.scope_type === "partial" ? "Parziale" : "Completa"}` : ""}
                {event.filename ? ` · ${event.filename}` : ""}
              </div>
            </button>)}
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
                      <span>Prima PZ: <b>{numeric(event.old_qty)}</b></span><span>Dopo PZ: <b>{numeric(event.new_qty)}</b></span>
                      <span>Prima GR: <b>{numeric(event.old_qty_gr)}</b></span><span>Dopo GR: <b>{numeric(event.new_qty_gr)}</b></span>
                      <span>Prima ML: <b>{numeric(event.old_qty_ml)}</b></span><span>Dopo ML: <b>{numeric(event.new_qty_ml)}</b></span>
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
            <div className="max-h-[70vh] overflow-auto rounded-xl border">
              <table className="min-w-full text-left text-sm"><thead className="sticky top-0 bg-slate-100 text-slate-700"><tr>
                <th className="whitespace-nowrap p-3">Codice</th><th className="min-w-52 p-3">Descrizione</th>
                {selected.kind === "upload" ? <><th className="p-3 text-right">Qtà gestionale</th><th className="p-3 text-right">Carico</th><th className="p-3 text-right">Scarico</th></> :
                  selected.type === "recount" ? <><th className="p-3 text-right">Prima PZ</th><th className="p-3 text-right">Dopo PZ</th><th className="p-3 text-right">Prima GR</th><th className="p-3 text-right">Dopo GR</th><th className="p-3 text-right">Prima ML</th><th className="p-3 text-right">Dopo ML</th></> :
                  <><th className="p-3 text-center">Cont.</th><th className="p-3 text-right">Qtà fisica</th><th className="p-3 text-right">Qtà gestionale</th><th className="p-3 text-right">Differenza</th><th className="p-3 text-right">Valore €</th></>}
              </tr></thead><tbody className="divide-y">
                {filteredRows.map((row, i) => <tr key={String(row.id || i)} className="hover:bg-slate-50"><td className="p-3 font-medium">{row.item_code || "—"}</td><td className="p-3">{row.description || "—"}{row.item_id && <button type="button" className="ml-3 whitespace-nowrap rounded-lg border border-blue-200 px-2 py-1 text-xs text-blue-700 hover:bg-blue-50" onClick={() => openTimeline(String(row.item_id))}>Cronologia</button>}</td>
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
