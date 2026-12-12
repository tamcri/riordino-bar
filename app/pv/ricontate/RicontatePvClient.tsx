"use client";

import { useEffect, useState } from "react";

type Article = {
  id: string;
  item_id: string;
  code: string;
  description: string | null;
  um: string | null;
  peso_kg: number | null;
  volume_ml_per_unit: number | null;
};
type RecountRequest = {
  id: string;
  status: "pending" | "in_progress";
  requested_at: string;
  requested_by_username: string;
  note: string | null;
  inventory_date: string;
  inventory_label: string | null;
  articles: Article[];
};
type QtyInput = { qty: string; qty_gr: string; qty_ml: string };

function formatDate(value: string) {
  if (!value) return "—";
  const d = new Date(value.includes("T") ? value : `${value}T12:00:00`);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleDateString("it-IT");
}
function unitFor(a: Article): "PZ" | "KG" | "ML" {
  if (Number(a.volume_ml_per_unit || 0) > 0) return "ML";
  const u = String(a.um || "PZ").trim().toUpperCase();
  if (["KG"].includes(u)) return "KG";
  if (["ML", "LT", "L"].includes(u)) return "ML";
  return "PZ";
}
function validWhole(v: string): boolean {
  return /^\d+$/.test(v.trim()) && Number.isSafeInteger(Number(v)) && Number(v) >= 0;
}

export default function RicontatePvClient() {
  const [requests, setRequests] = useState<RecountRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [values, setValues] = useState<Record<string, QtyInput>>({});
  const [operators, setOperators] = useState<Record<string, string>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [message, setMessage] = useState("");

  async function load() {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/pv/ricontate", { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) throw new Error(json?.error || "Impossibile caricare le ricontate");
      setRequests(Array.isArray(json.requests) ? json.requests : []);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Errore caricamento ricontate");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { void load(); }, []);

  function updateValue(itemId: string, field: keyof QtyInput, value: string) {
    if (value !== "" && !/^\d+$/.test(value)) return;
    setValues((prev) => ({
      ...prev,
      [itemId]: { ...prev[itemId], [field]: value },
    }));
  }

  function requestComplete(request: RecountRequest): boolean {
    if (!operators[request.id]?.trim() || !request.articles.length) return false;
    return request.articles.every((article) => {
      const value = values[article.id] || { qty: "", qty_gr: "", qty_ml: "" };
      const unit = unitFor(article);
      if (unit === "PZ") return validWhole(value.qty);
      if (unit === "ML") return validWhole(value.qty_ml);
      return validWhole(value.qty) && validWhole(value.qty_gr);
    });
  }

  async function confirm(request: RecountRequest) {
    if (!requestComplete(request) || savingId) return;
    const ok = window.confirm(
      `Confermi la riconta dei ${request.articles.length} articoli?\n\n` +
      "Le nuove quantità sostituiranno quelle registrate per gli articoli richiesti. Anche zero è valido. L'operazione non può essere ripetuta."
    );
    if (!ok) return;
    setSavingId(request.id);
    setError("");
    setMessage("");
    try {
      const rows = request.articles.map((a) => {
        const v = values[a.id];
        const unit = unitFor(a);
        return {
          item_id: a.item_id,
          qty: unit === "ML" ? 0 : Number(v.qty || 0),
          qty_gr: unit === "KG" ? Number(v.qty_gr || 0) : 0,
          qty_ml: unit === "ML" ? Number(v.qty_ml || 0) : 0,
        };
      });
      const res = await fetch("/api/pv/ricontate/confirm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ request_id: request.id, operatore: operators[request.id].trim(), rows }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) throw new Error(json?.error || "Salvataggio riconta non riuscito");
      setMessage(`Riconta confermata: ${json.saved} articoli aggiornati. Storico registrato.`);
      setValues((prev) => {
        const next = { ...prev };
        request.articles.forEach((a) => delete next[a.id]);
        return next;
      });
      await load();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Errore salvataggio riconta");
    } finally {
      setSavingId(null);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <button type="button" className="rounded-xl border bg-white px-4 py-2 text-sm hover:bg-gray-50" onClick={() => void load()} disabled={loading || !!savingId}>
          {loading ? "Aggiornamento…" : "Aggiorna richieste"}
        </button>
      </div>
      {message && <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">{message}</p>}
      {error && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</p>}
      {loading && <p className="text-sm text-slate-500">Caricamento richieste…</p>}
      {!loading && !error && requests.length === 0 && <div className="rounded-2xl border bg-white p-6 text-sm text-slate-600">Non ci sono ricontate da eseguire per questo Punto Vendita.</div>}
      {requests.map((request) => (
        <section key={request.id} className="rounded-2xl border bg-white p-4 md:p-5 space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="font-semibold text-slate-900">{request.inventory_label || "Inventario"}</h2>
              <p className="text-xs text-slate-600">Data inventario: {formatDate(request.inventory_date)} · Richiesta: {formatDate(request.requested_at)} · Da: {request.requested_by_username}</p>
            </div>
            <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-medium text-amber-900">{request.status === "in_progress" ? "In lavorazione" : "Da eseguire"}</span>
          </div>
          {request.note && <p className="text-sm text-slate-600">Nota: {request.note}</p>}
          <p className="text-sm text-slate-700">Articoli richiesti: <b>{request.articles.length}</b>. Inserisci il conteggio effettivo, anche se è <b>0</b>. I campi vuoti non sono validi.</p>
          <label className="block max-w-sm text-sm font-medium text-slate-800">
            Nome operatore che ha ricontato
            <input maxLength={80} value={operators[request.id] ?? ""} onChange={(e) => setOperators((p) => ({ ...p, [request.id]: e.target.value }))} placeholder="Nome e cognome" className="mt-1 w-full rounded-xl border p-3" disabled={!!savingId} />
          </label>
          <div className="overflow-x-auto rounded-xl border">
            <table className="min-w-full text-left text-sm">
              <thead className="bg-slate-50"><tr><th className="p-3">Codice</th><th className="p-3">Descrizione</th><th className="p-3">Unità</th><th className="p-3">Quantità ricontata</th></tr></thead>
              <tbody className="divide-y">
                {request.articles.map((item) => {
                  const unit = unitFor(item);
                  const v = values[item.id] || { qty: "", qty_gr: "", qty_ml: "" };
                  const field = (name: keyof QtyInput, label: string) => (
                    <label className="inline-flex items-center gap-2 text-xs" key={name}>
                      <span>{label}</span>
                      <input className="w-24 rounded-lg border p-2 text-base" type="text" inputMode="numeric" pattern="[0-9]*" placeholder="0" value={v[name]} onChange={(e) => updateValue(item.id, name, e.target.value)} disabled={!!savingId} aria-label={`${item.code} ${label}`} />
                    </label>
                  );
                  return <tr key={item.id}>
                    <td className="p-3 font-semibold">{item.code}</td>
                    <td className="p-3">{item.description || "—"}</td>
                    <td className="p-3">{unit}</td>
                    <td className="p-3"><div className="flex flex-wrap gap-3">{unit === "ML" ? field("qty_ml", "Totale ML") : unit === "KG" ? <>{field("qty", "PZ chiusi")}{field("qty_gr", "GR aperti")}</> : field("qty", "PZ")}</div></td>
                  </tr>;
                })}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-slate-500">La conferma salva anche le quantità precedenti nello storico. I valori TeamSystem non sono mostrati al PV.</p>
            <button type="button" onClick={() => void confirm(request)} disabled={!requestComplete(request) || !!savingId || loading} className="rounded-xl bg-emerald-700 px-5 py-3 text-sm font-semibold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50">
              {savingId === request.id ? "Conferma in corso…" : "Conferma riconta"}
            </button>
          </div>
        </section>
      ))}
    </div>
  );
}
