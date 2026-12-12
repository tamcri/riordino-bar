// app/pv/layout.tsx
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { parseSessionValue, COOKIE_NAME } from "@/lib/auth";
import UserTopBarClient from "../../components/UserTopBarClient";
import { resolvePvAccess } from "@/lib/pvAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

export default async function PvLayout({ children }: { children: React.ReactNode }) {
  const cookieStore = cookies();
  const raw = cookieStore.get(COOKIE_NAME)?.value;
  const session = parseSessionValue(raw);

  if (!session) redirect("/login");

  const username = session.username ?? "Utente";
  const role = session.role ?? null;

  if (role !== "punto_vendita") {
    redirect(role === "admin" ? "/admin" : "/user");
  }

  // Il profilo autorizzativo viene letto dal database, non dai parametri della pagina.
  const access = await resolvePvAccess(session);
  const cashOnly = access.profile === "cash_operator";
  let pendingRecounts = 0;
  if (!cashOnly && access.assignedPvId) {
    const { count, error } = await supabaseAdmin
      .from("inventory_recount_requests")
      .select("id", { count: "exact", head: true })
      .eq("pv_id", access.assignedPvId)
      .in("status", ["pending", "in_progress"]);
    if (error) console.error("[pv/layout] conteggio ricontate", error.message);
    else pendingRecounts = count ?? 0;
  }

  return (
    <div className="min-h-screen bg-gray-100">
      <header className="bg-slate-900 text-white">
        <div className="mx-auto max-w-6xl px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-xl bg-emerald-600 flex items-center justify-center font-bold">
              PV
            </div>
            <div>
              <div className="text-lg font-semibold tracking-wide">3M CONTROL</div>
              <div className="text-xs text-slate-200">Area Punto Vendita</div>
            </div>
          </div>

          <UserTopBarClient username={username} />
        </div>
      </header>

      <nav className="bg-white border-b">
        <div className="mx-auto max-w-6xl px-6 py-3 flex items-center gap-3 flex-wrap">
          {!cashOnly && (<>
          <Link
            href="/pv/inventario"
            className="inline-flex items-center rounded-xl px-4 py-2 text-sm font-medium bg-emerald-600 text-white hover:bg-emerald-700"
          >
            Inventario PV
          </Link>

          <Link
            href="/pv/inventario/history"
            className="inline-flex items-center rounded-xl px-4 py-2 text-sm font-medium bg-emerald-700 text-white hover:bg-emerald-800"
          >
            Storico Inventari
          </Link>

          <Link
            href="/pv/ricontate"
            className="inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-medium bg-teal-700 text-white hover:bg-teal-800"
          >
            Ricontate richieste
            {pendingRecounts > 0 && <span className="rounded-full bg-white px-2 py-0.5 text-xs font-bold text-teal-800">{pendingRecounts}</span>}
          </Link>

          <Link
            href="/pv/ordini"
            className="inline-flex items-center rounded-xl px-4 py-2 text-sm font-medium bg-indigo-600 text-white hover:bg-indigo-700"
          >
            Ordini
          </Link>

          <Link
           href="/pv/ordini/storico"
           className="inline-flex items-center rounded-xl px-4 py-2 text-sm font-medium bg-indigo-700 text-white hover:bg-indigo-800"
            >
            Storico Ordini
          </Link>

          <Link
            href="/pv/scarico-rimanenze"
            className="inline-flex items-center rounded-xl px-4 py-2 text-sm font-medium bg-slate-700 text-white hover:bg-slate-800"
          >
            Scarico Rimanenze
          </Link>

          </>)}
          <Link
            href="/pv/riepilogo-incassato"
            className="inline-flex items-center rounded-xl px-4 py-2 text-sm font-medium bg-amber-600 text-white hover:bg-amber-700"
          >
            Riepilogo Incassato
          </Link>

          {!cashOnly && (
          <Link
            href="/pv/turni"
            className="inline-flex items-center rounded-xl px-4 py-2 text-sm font-medium bg-sky-700 text-white hover:bg-sky-800"
          >
            Turni
          </Link>
          )}
        </div>
      </nav>

      <main className="mx-auto max-w-6xl px-6 py-6">{children}</main>
    </div>
  );
}
