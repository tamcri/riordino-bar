import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { resolvePvAccess } from "@/lib/pvAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

export async function GET(req: Request) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);
  if (!session || session.role !== "admin") {
    return NextResponse.json({ ok: false, error: "Non autorizzato" }, { status: 401 });
  }
  try {
    const access = await resolvePvAccess(session);
    if (access.profile !== "standard") {
      return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
    }

    const params = new URL(req.url).searchParams;
    if (params.get("mode") === "categories") {
      const { data, error } = await supabaseAdmin.from("categories")
        .select("id, name").order("name", { ascending: true }).limit(500);
      if (error) throw new Error(error.message);
      return NextResponse.json({ ok: true, categories: data ?? [] });
    }

    const query = String(params.get("q") ?? "").trim();
    const categoryId = String(params.get("category_id") ?? "").trim();
    if (query.length < 2 || query.length > 100 || (categoryId && !uuid(categoryId))) {
      return NextResponse.json({ ok: false, error: "Ricerca o categoria non valida" }, { status: 400 });
    }

    // Due ricerche separate evitano di interpolare testo libero in una espressione PostgREST .or().
    const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
    const makeQuery = (column: "code" | "description") => {
      let q = supabaseAdmin.from("items")
        .select("id, code, description, um").ilike(column, pattern)
        .order("code", { ascending: true }).limit(40);
      if (categoryId) q = q.eq("category_id", categoryId);
      return q;
    };
    const [codes, descriptions] = await Promise.all([makeQuery("code"), makeQuery("description")]);
    if (codes.error || descriptions.error) throw new Error(codes.error?.message || descriptions.error?.message);
    const merged = new Map<string, { id: string; code: string; description: string | null; um: string | null }>();
    for (const item of [...(codes.data ?? []), ...(descriptions.data ?? [])]) {
      merged.set(String(item.id), item);
    }
    const items = [...merged.values()].sort((a, b) => a.code.localeCompare(b.code, "it")).slice(0, 60);
    return NextResponse.json({ ok: true, items });
  } catch (error: any) {
    const message = error instanceof Error ? error.message : "Errore ricerca articoli";
    return NextResponse.json({ ok: false, error: message }, { status: message === "FORBIDDEN" ? 403 : 500 });
  }
}
