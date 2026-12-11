// app/api/inventories/excel/route.ts
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { buildInventoryXlsx } from "@/lib/excel/inventory";
import {
  getCategoryItemsUniverse,
  type CategoryUniverseItem,
} from "@/lib/shared/getCategoryItemsUniverse";
import {
  resolveLogicalCategory,
  type LogicalCategory,
} from "@/lib/shared/resolveLogicalCategory";

export const runtime = "nodejs";

function isUuid(v: string | null) {
  if (!v) return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    v.trim()
  );
}

function isIsoDate(v: string | null) {
  if (!v) return false;
  return /^\d{4}-\d{2}-\d{2}$/.test(v.trim());
}

// interpreta "" / "null" come NULL (Rapido: categoria = Nessuna/Tutte)
function normNullParam(v: string | null): string | null {
  const s = (v || "").trim();
  if (!s) return null;
  if (s.toLowerCase() === "null") return null;
  return s;
}

function safeFilePart(s: string, maxLen = 40) {
  const out = String(s || "")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[^a-z0-9\-_]+/gi, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return out.slice(0, maxLen) || "INV";
}

const USER_TABLE_CANDIDATES = ["app_user", "app_users", "utenti", "users"];

async function lookupPvIdFromUserTables(username: string): Promise<string | null> {
  for (const table of USER_TABLE_CANDIDATES) {
    const { data, error } = await supabaseAdmin
      .from(table)
      .select("pv_id")
      .eq("username", username)
      .maybeSingle();

    if (error) continue;

    const pv_id = (data as any)?.pv_id ?? null;
    if (pv_id && isUuid(pv_id)) return pv_id;
    return null;
  }
  return null;
}

async function lookupPvIdFromUsernameCode(username: string): Promise<string | null> {
  const code = (username || "").trim().split(/\s+/)[0]?.toUpperCase();
  if (!code || code.length > 5) return null;

  const { data, error } = await supabaseAdmin
    .from("pvs")
    .select("id")
    .eq("is_active", true)
    .eq("code", code)
    .maybeSingle();

  if (error) return null;
  return (data as any)?.id ?? null;
}

async function requirePvIdForPuntoVendita(username: string): Promise<string> {
  const pvFromUsers = await lookupPvIdFromUserTables(username);
  if (pvFromUsers) return pvFromUsers;

  const pvFromCode = await lookupPvIdFromUsernameCode(username);
  if (pvFromCode) return pvFromCode;

  throw new Error("Utente punto vendita senza PV assegnato (pv_id mancante).");
}

async function loadCategories(): Promise<LogicalCategory[]> {
  const { data, error } = await supabaseAdmin
    .from("categories")
    .select("id, name, slug, is_active")
    .order("name", { ascending: true });

  if (error) throw error;
  return (data ?? []) as LogicalCategory[];
}

async function loadAllItems(): Promise<CategoryUniverseItem[]> {
  const { data, error } = await supabaseAdmin
    .from("items")
    .select(`
      id,
      code,
      description,
      barcode,
      prezzo_vendita_eur,
      is_active,
      um,
      peso_kg,
      volume_ml_per_unit,
      category_id,
      subcategory_id
    `)
    .order("code", { ascending: true });

  if (error) throw error;
  return (data ?? []) as CategoryUniverseItem[];
}

export async function GET(req: Request) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);
  if (!session || !["admin", "amministrativo", "punto_vendita"].includes(session.role)) {
    return NextResponse.json({ ok: false, error: "Non autorizzato" }, { status: 401 });
  }

  const url = new URL(req.url);

  // se arriva header_id, esporta QUEL singolo inventario
  const header_id = (url.searchParams.get("header_id") || "").trim();

  let pvFromSession: string | null = null;
  if (session.role === "punto_vendita") {
    try {
      pvFromSession = await requirePvIdForPuntoVendita(session.username);
    } catch (e: any) {
      return NextResponse.json(
        { ok: false, error: e?.message || "Non autorizzato" },
        { status: 401 }
      );
    }
  }

  // =========================
  // PATH A: export by header_id
  // =========================
  if (header_id) {
    if (!isUuid(header_id)) {
      return NextResponse.json({ ok: false, error: "header_id non valido" }, { status: 400 });
    }

    const { data: h, error: hErr } = await supabaseAdmin
      .from("inventories_headers")
      .select(
        "id, pv_id, category_id, subcategory_id, inventory_date, operatore, label, rapid_session_id, created_by_username"
      )
      .eq("id", header_id)
      .maybeSingle();

    if (hErr) return NextResponse.json({ ok: false, error: hErr.message }, { status: 500 });
    if (!h) {
      return NextResponse.json(
        { ok: false, error: "Inventario non trovato (header)" },
        { status: 404 }
      );
    }

    const pv_id = String((h as any).pv_id || "").trim();
    const category_id: string | null = (h as any).category_id
      ? String((h as any).category_id)
      : null;
    const subcategory_id: string | null = (h as any).subcategory_id
      ? String((h as any).subcategory_id)
      : null;
    const inventory_date = String((h as any).inventory_date || "").trim();
    const rapid_session_id: string | null = (h as any).rapid_session_id
      ? String((h as any).rapid_session_id)
      : null;

    if (session.role === "punto_vendita") {
      if (!pvFromSession || pvFromSession !== pv_id) {
        return NextResponse.json({ ok: false, error: "Non autorizzato." }, { status: 401 });
      }

      const createdBy = String((h as any).created_by_username || "").trim();
      if (createdBy && createdBy !== session.username) {
        return NextResponse.json({ ok: false, error: "Non autorizzato." }, { status: 401 });
      }
    }

    if (category_id !== null && !isUuid(category_id)) {
      return NextResponse.json({ ok: false, error: "category_id non valido" }, { status: 400 });
    }
    if (subcategory_id && !isUuid(subcategory_id)) {
      return NextResponse.json(
        { ok: false, error: "subcategory_id non valido" },
        { status: 400 }
      );
    }
    if (!isIsoDate(inventory_date)) {
      return NextResponse.json(
        { ok: false, error: "inventory_date non valida (YYYY-MM-DD)" },
        { status: 400 }
      );
    }

    const pvRes = await supabaseAdmin
      .from("pvs")
      .select("id, code, name")
      .eq("id", pv_id)
      .maybeSingle();

    if (pvRes.error) {
      return NextResponse.json({ ok: false, error: pvRes.error.message }, { status: 500 });
    }

    const pvLabel = pvRes.data
      ? `${(pvRes.data as any).code} — ${(pvRes.data as any).name}`
      : pv_id;

    let categoryName = "Tutte";
    if (category_id) {
      const catRes = await supabaseAdmin
        .from("categories")
        .select("id, name")
        .eq("id", category_id)
        .maybeSingle();

      if (catRes.error) {
        return NextResponse.json({ ok: false, error: catRes.error.message }, { status: 500 });
      }

      categoryName = (catRes.data as any)?.name ?? "";
    }

    let subcategoryName = "—";
    if (subcategory_id) {
      const subRes = await supabaseAdmin
        .from("subcategories")
        .select("id, name")
        .eq("id", subcategory_id)
        .maybeSingle();

      if (subRes.error) {
        return NextResponse.json({ ok: false, error: subRes.error.message }, { status: 500 });
      }

      subcategoryName = (subRes.data as any)?.name ?? "";
    }

    const operatore = String((h as any).operatore || "").trim() || "—";
    const label = String((h as any).label || "").trim() || "";

    const categories = await loadCategories();

    const logicalCategory = resolveLogicalCategory({
      categoryId: category_id,
      label,
      categories,
    });

    if (!category_id && logicalCategory.resolvedCategoryName) {
      categoryName = logicalCategory.resolvedCategoryName;
    }

    let q = supabaseAdmin
      .from("inventories")
      .select("item_id, qty, qty_gr, qty_ml, created_by_username")
      .eq("pv_id", pv_id)
      .eq("inventory_date", inventory_date);

    if (category_id) q = q.eq("category_id", category_id);
    else q = q.is("category_id", null);

    if (subcategory_id) q = q.eq("subcategory_id", subcategory_id);
    else q = q.is("subcategory_id", null);

    if (rapid_session_id) q = q.eq("rapid_session_id", rapid_session_id);
    else q = q.is("rapid_session_id", null);

    const { data: invRows, error: invErr } = await q;
    if (invErr) return NextResponse.json({ ok: false, error: invErr.message }, { status: 500 });

    const inv = (invRows || []) as any[];

    const invByItemId = new Map<
      string,
      {
        qty: number;
        qty_gr: number;
        qty_ml: number;
      }
    >();

    for (const r of inv) {
      const itemId = String(r?.item_id ?? "").trim();
      if (!isUuid(itemId)) continue;

      invByItemId.set(itemId, {
        qty: Number.isFinite(Number(r?.qty)) ? Number(r?.qty) : 0,
        qty_gr: Number.isFinite(Number(r?.qty_gr)) ? Number(r?.qty_gr) : 0,
        qty_ml: Number.isFinite(Number(r?.qty_ml)) ? Number(r?.qty_ml) : 0,
      });
    }

    let exportItems: CategoryUniverseItem[] = [];

    if (logicalCategory.resolvedCategoryId) {
      const allItems = await loadAllItems();

      exportItems = getCategoryItemsUniverse({
        items: allItems,
        resolvedCategoryId: logicalCategory.resolvedCategoryId,
      });
    } else {
      const itemIds = Array.from(invByItemId.keys());

      if (itemIds.length > 0) {
        const { data: items, error: itemsErr } = await supabaseAdmin
          .from("items")
          .select(`
            id,
            code,
            description,
            barcode,
            prezzo_vendita_eur,
            is_active,
            um,
            peso_kg,
            volume_ml_per_unit,
            category_id,
            subcategory_id
          `)
          .in("id", itemIds);

        if (itemsErr) {
          return NextResponse.json({ ok: false, error: itemsErr.message }, { status: 500 });
        }

        exportItems = (items ?? []) as CategoryUniverseItem[];
      }
    }

    const catIds = Array.from(
      new Set(
        exportItems
          .map((x) => x.category_id)
          .filter((x): x is string => !!x && isUuid(x))
      )
    );
    const subIds = Array.from(
      new Set(
        exportItems
          .map((x) => x.subcategory_id)
          .filter((x): x is string => !!x && isUuid(x))
      )
    );

    const catNameById = new Map<string, string>();
    const subNameById = new Map<string, string>();

    if (catIds.length > 0) {
      const { data: cats, error: catsErr } = await supabaseAdmin
        .from("categories")
        .select("id, name")
        .in("id", catIds);

      if (catsErr) {
        return NextResponse.json({ ok: false, error: catsErr.message }, { status: 500 });
      }

      for (const c of (cats || []) as any[]) {
        const id = String(c?.id ?? "").trim();
        if (!isUuid(id)) continue;
        catNameById.set(id, String(c?.name ?? "").trim());
      }
    }

    if (subIds.length > 0) {
      const { data: subs, error: subsErr } = await supabaseAdmin
        .from("subcategories")
        .select("id, name")
        .in("id", subIds);

      if (subsErr) {
        return NextResponse.json({ ok: false, error: subsErr.message }, { status: 500 });
      }

      for (const s of (subs || []) as any[]) {
        const id = String(s?.id ?? "").trim();
        if (!isUuid(id)) continue;
        subNameById.set(id, String(s?.name ?? "").trim());
      }
    }

    const lines = exportItems
      .map((it) => {
        const invRow = invByItemId.get(String(it.id).trim());

        const pz = invRow?.qty ?? 0;
        const gr = invRow?.qty_gr ?? 0;
        const ml = invRow?.qty_ml ?? 0;

        const cid = it.category_id ?? null;
        const sid = it.subcategory_id ?? null;

        const cname = cid ? catNameById.get(cid) || "" : "";
        const sname = sid ? subNameById.get(sid) || "" : "";

        return {
          code: String(it.code ?? ""),
          description: String(it.description ?? ""),
          qty: Number.isFinite(pz) ? pz : 0,
          qty_gr: Number.isFinite(gr) ? gr : 0,
          qty_ml: Number.isFinite(ml) ? ml : 0,
          category_name: cname || null,
          subcategory_name: sname || null,
        };
      })
      .sort((a, b) => {
        const da = String(a.description ?? "").trim();
        const db = String(b.description ?? "").trim();
        const cmp = da.localeCompare(db, "it", { sensitivity: "base" });
        if (cmp !== 0) return cmp;
        return String(a.code ?? "").localeCompare(String(b.code ?? ""), "it", {
          sensitivity: "base",
        });
      });

    const xlsx = await buildInventoryXlsx(
      { inventoryDate: inventory_date, operatore, pvLabel, categoryName, subcategoryName },
      lines
    );

    const pvCode = (pvRes.data as any)?.code ?? "PV";
    const labelPart = label ? safeFilePart(label) : "INV";
    const filename = `inventario_${pvCode}_${inventory_date}_${labelPart}.xlsx`;

    return new NextResponse(new Uint8Array(xlsx), {
      status: 200,
      headers: {
        "content-type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="${filename}"`,
        "cache-control": "no-store",
      },
    });
  }

  // =========================
  // PATH B: compatibilita con link precedenti senza header_id.
  // Non sommare mai le righe di sessioni diverse: risolvi prima un solo header.
  // =========================
  const pv_id_qs = (url.searchParams.get("pv_id") || "").trim();
  const category_id = normNullParam(url.searchParams.get("category_id"));
  const subcategory_id = normNullParam(url.searchParams.get("subcategory_id"));
  const inventory_date = (url.searchParams.get("inventory_date") || "").trim();
  const rapid_session_id = normNullParam(url.searchParams.get("rapid_session_id"));

  if (category_id && !isUuid(category_id)) {
    return NextResponse.json({ ok: false, error: "category_id non valido" }, { status: 400 });
  }
  if (subcategory_id && !isUuid(subcategory_id)) {
    return NextResponse.json({ ok: false, error: "subcategory_id non valido" }, { status: 400 });
  }
  if (subcategory_id && !category_id) {
    return NextResponse.json({ ok: false, error: "La sottocategoria richiede una categoria" }, { status: 400 });
  }
  if (rapid_session_id && !isUuid(rapid_session_id)) {
    return NextResponse.json({ ok: false, error: "rapid_session_id non valido" }, { status: 400 });
  }
  if (!isIsoDate(inventory_date)) {
    return NextResponse.json({ ok: false, error: "inventory_date non valida (YYYY-MM-DD)" }, { status: 400 });
  }

  const effectivePvId = session.role === "punto_vendita" ? pvFromSession || "" : pv_id_qs;
  if (!isUuid(effectivePvId)) {
    return NextResponse.json({ ok: false, error: "pv_id non valido" }, { status: 400 });
  }
  if (session.role === "punto_vendita" && pv_id_qs && pv_id_qs !== effectivePvId) {
    return NextResponse.json({ ok: false, error: "Non autorizzato" }, { status: 403 });
  }

  let hq = supabaseAdmin
    .from("inventories_headers")
    .select("id")
    .eq("pv_id", effectivePvId)
    .eq("inventory_date", inventory_date);

  hq = category_id ? hq.eq("category_id", category_id) : hq.is("category_id", null);
  hq = subcategory_id ? hq.eq("subcategory_id", subcategory_id) : hq.is("subcategory_id", null);
  if (rapid_session_id) hq = hq.eq("rapid_session_id", rapid_session_id);

  // Due header bastano per riconoscere una richiesta ambigua.
  const { data: matchingHeaders, error: matchingErr } = await hq.limit(2);
  if (matchingErr) {
    return NextResponse.json({ ok: false, error: matchingErr.message }, { status: 500 });
  }
  if (!matchingHeaders?.length) {
    return NextResponse.json({ ok: false, error: "Inventario non trovato" }, { status: 404 });
  }
  if (matchingHeaders.length !== 1) {
    return NextResponse.json(
      {
        ok: false,
        code: "INVENTORY_AMBIGUOUS",
        error: "Esistono piu inventari per questi filtri. Apri lo Storico e scarica l'Excel del singolo inventario.",
      },
      { status: 409 }
    );
  }

  // Riutilizzo il percorso A: il filtro sulle righe avverra per l'esatta
  // combinazione PV/data/categoria/sottocategoria/sessione dell'header.
  const exactUrl = new URL(req.url);
  exactUrl.searchParams.set("header_id", matchingHeaders[0].id);
  return GET(new Request(exactUrl.toString(), { headers: req.headers }));
}
