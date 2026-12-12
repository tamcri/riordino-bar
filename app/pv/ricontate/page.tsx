// app/pv/ricontate/page.tsx
import RicontatePvClient from "./RicontatePvClient";

export default function RicontatePage() {
  return (
    <section className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold text-slate-900">Ricontate richieste dall'Admin</h1>
        <p className="mt-1 text-sm text-slate-600">
          Visualizza solo gli articoli che l'Admin ti ha chiesto di verificare.
        </p>
      </div>
      <RicontatePvClient />
    </section>
  );
}
