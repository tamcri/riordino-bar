import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";
import { syncPvStockFromInventory } from "@/lib/deposits/syncPvStockFromInventory";
import { mergePartialRecount } from "@/lib/progressivi/mergePartialRecount";

export const runtime = "nodejs";

type MlMode = "fixed" | "mixed";

type Row = {
  item_id: string;
  qty: number;
  qty_ml?: number;
  qty_gr?: number;
  ml_mode?: MlMode;
};

type Body = {
  pv_id?: string;
  category_id?: string;
  subcategory_id?: string | null;
  inventory_date?: string;
  operatore?: string;
  label?: string;
  rapid_session_id?: string;
  rows?: Row[];
  force_overwrite?: boolean;
  mode?: "close" | "continue";
  recount_mode?: boolean;
};

type NormalizedInventoryRow = {
  item_id: string;
  qty: number;
  qty_ml: number;
  qty_gr: number;
  um: string | null;
  peso_kg: number | null;
  volume_ml_per_unit: number | null;
};

function isUuid(v: string | null | undefined) {
  if (!v) return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    v.trim()
  );
}

function clampInt(n: any) {
  const x = Number(n);
  if (!Number.isFinite(x)) return 0;
  return Math.max(0, Math.trunc(x));
}

const MAX_GR = 1_000_000_000;
function clampGr(n: any) {
  return Math.min(MAX_GR, clampInt(n));
}

function normMlMode(v: any): MlMode | null {
  return v === "fixed" || v === "mixed" ? v : null;
}

function normalizeUm(value: unknown): "PZ" | "KG" | "ML" | "ALTRO" {
  const um = String(value ?? "").trim().toUpperCase();
  if (um === "PZ") return "PZ";
  if (um === "KG") return "KG";
  if (um === "ML" || um === "LT" || um === "L") return "ML";
  return "ALTRO";
}

function computeEffectiveInventoryValue(
  row: NormalizedInventoryRow | null | undefined
): number {
  if (!row) return 0;

  const qty = Number(row.qty ?? 0);
  const qtyGr = Number(row.qty_gr ?? 0);
  const qtyMl = Number(row.qty_ml ?? 0);
  const pesoKg = Number(row.peso_kg ?? 0);
  const um = normalizeUm(row.um);

  if (um === "ML") {
    return qtyMl;
  }

  if (um === "KG") {
    if (pesoKg > 0) {
      return qty * pesoKg * 1000 + qtyGr;
    }
    return qtyGr;
  }

  return qty;
}

function rowChanged(
  oldRow: NormalizedInventoryRow | null | undefined,
  newRow: NormalizedInventoryRow | null | undefined
) {
  const oldEffective = computeEffectiveInventoryValue(oldRow);
  const newEffective = computeEffectiveInventoryValue(newRow);
  return oldEffective !== newEffective;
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
  return data?.id ?? null;
}

async function requirePvIdForPuntoVendita(username: string): Promise<string> {
  const pvFromUsers = await lookupPvIdFromUserTables(username);
  if (pvFromUsers) return pvFromUsers;

  const pvFromCode = await lookupPvIdFromUsernameCode(username);
  if (pvFromCode) return pvFromCode;

  throw new Error("Utente punto vendita senza PV assegnato (pv_id mancante).");
}

// Il Rapido si riconosce dalla sessione, NON dalla categoria.
// Categoria e sottocategoria possono essere valorizzate anche in Rapido.
// Gli inventari Standard storici continuano ad avere rapid_session_id NULL.
function normalizeOptionalUuidParam(raw: unknown): string | null {
  const value = String(raw ?? "").trim();
  return !value || value.toLowerCase() === "null" ? null : value;
}

async function invalidateProgressiviSnapshots(headerId: string) {
  const { data: snapshotHeaders, error: snapshotHeadersErr } = await supabaseAdmin
    .from("progressivi_report_headers")
    .select("id")
    .or(`current_header_id.eq.${headerId},previous_header_id.eq.${headerId}`);

  if (snapshotHeadersErr) {
    throw new Error(
      `Errore lettura snapshot report progressivi: ${snapshotHeadersErr.message}`
    );
  }

  const reportHeaderIds = Array.from(
    new Set(
      (snapshotHeaders ?? [])
        .map((row: any) => String(row?.id ?? "").trim())
        .filter(Boolean)
    )
  );

  if (reportHeaderIds.length === 0) return 0;

  const { error: deleteRowsErr } = await supabaseAdmin
    .from("progressivi_report_rows")
    .delete()
    .in("report_header_id", reportHeaderIds);

  if (deleteRowsErr) {
    throw new Error(
      `Errore cancellazione righe snapshot report progressivi: ${deleteRowsErr.message}`
    );
  }

  const { error: deleteHeadersErr } = await supabaseAdmin
    .from("progressivi_report_headers")
    .delete()
    .in("id", reportHeaderIds);

  if (deleteHeadersErr) {
    throw new Error(
      `Errore cancellazione header snapshot report progressivi: ${deleteHeadersErr.message}`
    );
  }

  return reportHeaderIds.length;
}

// Storico append-only: una verifica per ogni salvataggio in modalita riconta.
// La giacenza gestionale non viene dedotta: senza un nuovo confronto, resta NULL.
// Il conteggio prima/dopo viene salvato in colonne separate, senza interpretarlo
// come differenza tra fisico e gestionale.
type RecountHistoryRow = {
  item_id: string;
  item_code: string;
  description: string | null;
  um: string | null;
  old_qty: number;
  old_qty_gr: number;
  old_qty_ml: number;
  new_qty: number;
  new_qty_gr: number;
  new_qty_ml: number;
  qty_inventory: number;
};

async function saveRecountHistory(args: {
  pvId: string;
  headerId: string;
  categoryId: string | null;
  subcategoryId: string | null;
  inventoryDate: string;
  username: string;
  rows: RecountHistoryRow[];
}): Promise<string | null> {
  if (args.rows.length === 0) return null;
  const { data: check, error: checkError } = await supabaseAdmin
    .from("stock_history_checks")
    .insert({
      pv_id: args.pvId,
      inventory_header_id: args.headerId,
      category_id: args.categoryId,
      subcategory_id: args.subcategoryId,
      inventory_date: args.inventoryDate,
      checked_by_username: args.username,
      check_type: "recount",
      scope_type: "partial",
      upload_id: null,
    })
    .select("id")
    .single();

  if (checkError || !check?.id) {
    throw new Error(`Creazione storico riconta: ${checkError?.message ?? "ID mancante"}`);
  }
  const checkId = String(check.id);
  try {
    const historyRows = args.rows.map((r, i) => ({
      check_id: checkId,
      row_number: i + 1,
      item_id: r.item_id,
      item_code: r.item_code,
      description: r.description,
      um: r.um,
      was_counted: true,
      qty_inventory: r.qty_inventory,
      qty_gestionale: null,
      difference_qty: null,
      difference_value_eur: null,
      old_qty: r.old_qty,
      old_qty_gr: r.old_qty_gr,
      old_qty_ml: r.old_qty_ml,
      new_qty: r.new_qty,
      new_qty_gr: r.new_qty_gr,
      new_qty_ml: r.new_qty_ml,
    }));
    for (let i = 0; i < historyRows.length; i += 250) {
      const { error } = await supabaseAdmin
        .from("stock_history_check_rows")
        .insert(historyRows.slice(i, i + 250));
      if (error) throw new Error(`Righe storico riconta: ${error.message}`);
    }
  } catch (error) {
    // Non cancellare mai eventi storici precedenti.
    const { error: rowsCleanupError } = await supabaseAdmin
      .from("stock_history_check_rows")
      .delete()
      .eq("check_id", checkId);
    if (!rowsCleanupError) {
      await supabaseAdmin.from("stock_history_checks").delete().eq("id", checkId);
    } else {
      console.error("[inventories/save] cleanup storico riconta fallito", rowsCleanupError);
    }
    throw error;
  }
  return checkId;
}

// Lo storico iniziale manuale riguarda solo Tabacchi e Gratta e Vinci.
// Prima controlliamo la categoria anagrafica (quando esiste); per gli
// inventari Rapidi con category_id NULL usiamo il nome della sessione.
// Non consideriamo un inventario Rapido generico automaticamente manuale.
function isManualInitialInventoryName(name: string): boolean {
  const normalized = String(name ?? "")
    .toLocaleLowerCase("it-IT")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9&]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^inventario\s+/, "");

  return normalized === "tabacchi" ||
    normalized === "gratta e vinci" ||
    normalized === "gratta & vinci" ||
    normalized === "gratta vinci" ||
    normalized === "gratta e vinci g&v" ||
    normalized === "gratta e vinci gv" ||
    normalized === "g&v" ||
    normalized === "gv";
}

async function isManualInitialInventory(categoryId: string | null, label: string): Promise<boolean> {
  // Il nome dell'inventario Rapido e' necessario quando la categoria e' NULL.
  if (!categoryId) return isManualInitialInventoryName(label);

  const { data, error } = await supabaseAdmin
    .from("categories")
    .select("name")
    .eq("id", categoryId)
    .maybeSingle();
  if (error) throw new Error(`Lettura categoria per storico iniziale: ${error.message}`);

  // Quando c'e' una categoria anagrafica, e' quella a determinare il tipo:
  // una nota libera con scritto "Tabacchi" non deve cambiare classificazione.
  return isManualInitialInventoryName(String(data?.name ?? ""));
}

type InitialHistoryRow = {
  item_id: string;
  item_code: string;
  description: string | null;
  um: string | null;
  qty_inventory: number;
  new_qty: number;
  new_qty_gr: number;
  new_qty_ml: number;
};

// Snapshot append-only del PRIMO salvataggio fisico, non del gestionale.
// La riconta successiva resta registrata dalla funzione saveRecountHistory.
async function saveInitialInventoryHistory(args: {
  pvId: string;
  headerId: string;
  categoryId: string | null;
  subcategoryId: string | null;
  inventoryDate: string;
  username: string;
  rows: InitialHistoryRow[];
}): Promise<string | null> {
  if (args.rows.length === 0) return null;

  // Protezione contro doppi inserimenti: un solo evento initial per header.
  const { data: previous, error: previousError } = await supabaseAdmin
    .from("stock_history_checks")
    .select("id")
    .eq("inventory_header_id", args.headerId)
    .eq("check_type", "initial")
    .limit(1);
  if (previousError) throw new Error(`Lettura storico iniziale: ${previousError.message}`);
  if (previous && previous.length > 0) return String(previous[0].id);

  const { data: check, error: checkError } = await supabaseAdmin
    .from("stock_history_checks")
    .insert({
      pv_id: args.pvId,
      inventory_header_id: args.headerId,
      category_id: args.categoryId,
      subcategory_id: args.subcategoryId,
      inventory_date: args.inventoryDate,
      checked_by_username: args.username,
      check_type: "initial",
      // I soli articoli salvati sono conosciuti: non inventiamo gli zero.
      scope_type: "partial",
      upload_id: null,
    })
    .select("id")
    .single();
  if (checkError || !check?.id) {
    throw new Error(`Creazione storico iniziale: ${checkError?.message ?? "ID mancante"}`);
  }
  const checkId = String(check.id);
  try {
    const historyRows = args.rows.map((r, i) => ({
      check_id: checkId,
      row_number: i + 1,
      item_id: r.item_id,
      item_code: r.item_code,
      description: r.description,
      um: r.um,
      was_counted: true,
      qty_inventory: r.qty_inventory,
      qty_gestionale: null,
      difference_qty: null,
      difference_value_eur: null,
      old_qty: null,
      old_qty_gr: null,
      old_qty_ml: null,
      new_qty: r.new_qty,
      new_qty_gr: r.new_qty_gr,
      new_qty_ml: r.new_qty_ml,
    }));
    for (let i = 0; i < historyRows.length; i += 250) {
      const { error } = await supabaseAdmin
        .from("stock_history_check_rows")
        .insert(historyRows.slice(i, i + 250));
      if (error) throw new Error(`Righe storico iniziale: ${error.message}`);
    }
  } catch (error) {
    const { error: cleanupRowsError } = await supabaseAdmin
      .from("stock_history_check_rows")
      .delete()
      .eq("check_id", checkId);
    if (!cleanupRowsError) {
      const { error: cleanupHeaderError } = await supabaseAdmin
        .from("stock_history_checks")
        .delete()
        .eq("id", checkId);
      if (cleanupHeaderError) console.error("[inventories/save] cleanup storico iniziale", cleanupHeaderError);
    } else {
      console.error("[inventories/save] cleanup righe storico iniziale", cleanupRowsError);
    }
    throw error;
  }
  return checkId;
}

export async function POST(req: Request) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);

  if (!session || !["admin", "amministrativo", "punto_vendita"].includes(session.role)) {
    return NextResponse.json({ ok: false, error: "Non autorizzato" }, { status: 401 });
  }

  let access;
  try {
    access = await resolvePvAccess(session);
  } catch (error) {
    const message = error instanceof Error ? error.message : "UNAUTHORIZED";
    return NextResponse.json({ ok: false, error: message }, { status: message === "UNAUTHORIZED" ? 401 : 500 });
  }
  if (access.profile !== "standard") {
    return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
  }

  const body = (await req.json().catch(() => null)) as Body | null;
  if (!body) return NextResponse.json({ ok: false, error: "Body non valido" }, { status: 400 });

  const recountMode = body.recount_mode === true;

  const category_id = normalizeOptionalUuidParam(body.category_id);
  const subcategory_id = normalizeOptionalUuidParam(body.subcategory_id);
  const rapid_session_id = normalizeOptionalUuidParam(body.rapid_session_id);
  const isRapid = rapid_session_id !== null;

  if (rapid_session_id !== null && !isUuid(rapid_session_id)) {
    return NextResponse.json(
      { ok: false, error: "rapid_session_id non valido (UUID)." },
      { status: 400 }
    );
  }
  if (!isRapid && category_id === null) {
    return NextResponse.json(
      { ok: false, error: "Inventario Rapido: rapid_session_id mancante. Non posso salvare senza identificativo." },
      { status: 400 }
    );
  }
  if (subcategory_id !== null && category_id === null) {
    return NextResponse.json(
      { ok: false, error: "La sottocategoria richiede una categoria." },
      { status: 400 }
    );
  }

  const inventory_date = (body.inventory_date || "").trim();

  const operatore = (body.operatore || "").trim();
  if (!operatore) {
    return NextResponse.json({ ok: false, error: "Operatore mancante" }, { status: 400 });
  }
  if (operatore.length > 80) {
    return NextResponse.json(
      { ok: false, error: "Operatore troppo lungo (max 80)" },
      { status: 400 }
    );
  }

  const label_norm = String(body.label ?? "")
    .replace(/\s+/g, " ")
    .trim();

  if (!label_norm) {
    return NextResponse.json(
      {
        ok: false,
        code: "LABEL_REQUIRED",
        error: "Nome Categoria (nota) obbligatorio per salvare l’inventario.",
      },
      { status: 400 }
    );
  }
  if (label_norm.length > 80) {
    return NextResponse.json(
      { ok: false, error: "Etichetta troppo lunga (max 80)" },
      { status: 400 }
    );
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

  if (subcategory_id) {
    const { data: subRow, error: subErr } = await supabaseAdmin
      .from("subcategories")
      .select("id, category_id")
      .eq("id", subcategory_id)
      .maybeSingle();

    if (subErr) {
      return NextResponse.json({ ok: false, error: subErr.message }, { status: 500 });
    }
    if (!subRow?.id) {
      return NextResponse.json(
        { ok: false, error: "subcategory_id non esiste (FK)" },
        { status: 400 }
      );
    }
    if (subRow.category_id !== category_id) {
      return NextResponse.json(
        { ok: false, error: "La sottocategoria non appartiene alla categoria selezionata." },
        { status: 400 }
      );
    }
  }

  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (rows.length === 0) {
    return NextResponse.json({ ok: false, error: "Nessuna riga da salvare" }, { status: 400 });
  }
  if (rows.length > 3000) {
    return NextResponse.json(
      { ok: false, error: "Troppe righe in un colpo (max 3000)" },
      { status: 400 }
    );
  }

  const dateOrNull =
    inventory_date && /^\d{4}-\d{2}-\d{2}$/.test(inventory_date) ? inventory_date : null;
  if (!dateOrNull) {
    return NextResponse.json(
      { ok: false, error: "inventory_date non valida (YYYY-MM-DD)" },
      { status: 400 }
    );
  }

  let pv_id: string | null = (body.pv_id || "").trim() || null;

  if (session.role === "punto_vendita") {
    try {
      pv_id = await requirePvIdForPuntoVendita(session.username);
    } catch (e: any) {
      return NextResponse.json(
        { ok: false, error: e?.message || "Non autorizzato" },
        { status: 401 }
      );
    }
  } else {
    if (!isUuid(pv_id)) {
      return NextResponse.json({ ok: false, error: "pv_id non valido" }, { status: 400 });
    }
  }

  if (!pv_id) {
    return NextResponse.json({ ok: false, error: "pv_id mancante" }, { status: 400 });
  }

  try {
    await requirePvAccess(access, pv_id, "write");
  } catch (error) {
    const message = error instanceof Error ? error.message : "FORBIDDEN";
    if (message === "FORBIDDEN" || message === "UNAUTHORIZED") {
      return NextResponse.json({ ok: false, error: message }, { status: message === "FORBIDDEN" ? 403 : 401 });
    }
    throw error;
  }

  let existsQ = supabaseAdmin
    .from("inventories_headers")
    .select("id, created_by_username, category_id, subcategory_id")
    .eq("pv_id", pv_id)
    .eq("inventory_date", dateOrNull);

  if (isRapid) {
    // La sessione identifica UN SOLO inventario, qualunque sia la categoria.
    existsQ = existsQ.eq("rapid_session_id", rapid_session_id!);
  } else {
    if (category_id) existsQ = existsQ.eq("category_id", category_id);
    else existsQ = existsQ.is("category_id", null);
    if (subcategory_id) existsQ = existsQ.eq("subcategory_id", subcategory_id);
    else existsQ = existsQ.is("subcategory_id", null);
    existsQ = existsQ.is("rapid_session_id", null);
  }

  const { data: existing, error: existsErr } = await existsQ.limit(1);
  if (existsErr) return NextResponse.json({ ok: false, error: existsErr.message }, { status: 500 });

  const existingRow = Array.isArray(existing) && existing.length > 0 ? (existing[0] as any) : null;
  const existingId = existingRow?.id ?? null;
  const existingCreatedBy = (existingRow?.created_by_username ?? null) as string | null;

  // Non permettere di spostare involontariamente una sessione su un'altra categoria.
  // In tal caso la unique key sugli header sarebbe la stessa, ma le righe no.
  if (
    isRapid && existingId &&
    ((existingRow?.category_id ?? null) !== category_id ||
      (existingRow?.subcategory_id ?? null) !== subcategory_id)
  ) {
    return NextResponse.json(
      {
        ok: false,
        code: "SESSION_CATEGORY_MISMATCH",
        error: "Questa sessione appartiene a un'altra categoria o sottocategoria. Crea un nuovo inventario per cambiarla.",
      },
      { status: 409 }
    );
  }

  let existingRowsCount = 0;

  if (existingId) {
    let existingRowsExistsQ = supabaseAdmin
      .from("inventories")
      .select("item_id", { count: "exact", head: true })
      .eq("pv_id", pv_id)
      .eq("inventory_date", dateOrNull);

    if (isRapid) existingRowsExistsQ = existingRowsExistsQ.eq("rapid_session_id", rapid_session_id);
    else existingRowsExistsQ = existingRowsExistsQ.is("rapid_session_id", null);

    if (category_id) existingRowsExistsQ = existingRowsExistsQ.eq("category_id", category_id);
    else existingRowsExistsQ = existingRowsExistsQ.is("category_id", null);

    if (subcategory_id) existingRowsExistsQ = existingRowsExistsQ.eq("subcategory_id", subcategory_id);
    else existingRowsExistsQ = existingRowsExistsQ.is("subcategory_id", null);

    const { count, error: existingRowsExistsErr } = await existingRowsExistsQ;
    if (existingRowsExistsErr) {
      return NextResponse.json({ ok: false, error: existingRowsExistsErr.message }, { status: 500 });
    }

    existingRowsCount = Number(count || 0);
  }

  const orphanHeaderExists = !!existingId && existingRowsCount === 0;
  const alreadyExists = !!existingId && existingRowsCount > 0;

  if (
    alreadyExists &&
    existingCreatedBy &&
    existingCreatedBy !== session.username &&
    session.role !== "admin"
  ) {
    return NextResponse.json(
      {
        ok: false,
        error:
          "Esiste già un inventario per questa combinazione (PV/Categoria/Sottocategoria/Data) creato da un altro utente. Non puoi modificarlo.",
        code: "INVENTORY_ALREADY_EXISTS",
      },
      { status: 409 }
    );
  }

  {
    let dupeQ = supabaseAdmin
      .from("inventories_headers")
      .select("id")
      .eq("pv_id", pv_id)
      .eq("inventory_date", dateOrNull);

    if (!isRapid) {
      dupeQ = dupeQ.eq("label", label_norm);

      if (category_id) dupeQ = dupeQ.eq("category_id", category_id);
      else dupeQ = dupeQ.is("category_id", null);

      if (subcategory_id) dupeQ = dupeQ.eq("subcategory_id", subcategory_id);
      else dupeQ = dupeQ.is("subcategory_id", null);

      dupeQ = dupeQ.is("rapid_session_id", null);
    } else {
      dupeQ = dupeQ.eq("rapid_session_id", rapid_session_id);
    }

    if (existingId) {
      dupeQ = dupeQ.neq("id", existingId);
    }

    const { data: dupes, error: dupeErr } = await dupeQ.limit(1);
    if (dupeErr) return NextResponse.json({ ok: false, error: dupeErr.message }, { status: 500 });

    if (Array.isArray(dupes) && dupes.length > 0) {
      return NextResponse.json(
        {
          ok: false,
          code: "LABEL_ALREADY_EXISTS",
          error:
            "Esiste già un inventario con la stessa nota per questo stesso contesto inventario. Cambia la nota e riprova.",
        },
        { status: 409 }
      );
    }
  }

  let newInventoryHeaderId: string | null = null;

  if (!existingId) {
    const headerPayload = {
      pv_id,
      category_id,
      subcategory_id,
      inventory_date: dateOrNull,
      operatore,
      label: label_norm,
      created_by_username: session.username,
      updated_at: new Date().toISOString(),
      rapid_session_id,
    };

    const { data: insertedHeader, error: insErr } = await supabaseAdmin
      .from("inventories_headers")
      .insert(headerPayload as any)
      .select("id")
      .single();

    if (insErr) {
      console.error("[inventories/save] header insert error:", insErr);

      const msg = String(insErr.message || "");
      if (msg.toLowerCase().includes("duplicate") || msg.includes("23505")) {
        return NextResponse.json(
          {
            ok: false,
            code: "LABEL_ALREADY_EXISTS",
            error:
              "Esiste già un inventario con la stessa nota per questo stesso contesto inventario. Cambia la nota e riprova.",
          },
          { status: 409 }
        );
      }

      return NextResponse.json({ ok: false, error: insErr.message }, { status: 500 });
    }
    newInventoryHeaderId = String(insertedHeader?.id ?? "") || null;
  } else if (orphanHeaderExists) {
    const { error: updOrphanErr } = await supabaseAdmin
      .from("inventories_headers")
      .update({
        operatore,
        label: label_norm,
        updated_at: new Date().toISOString(),
      } as any)
      .eq("id", existingId);

    if (updOrphanErr) {
      console.error("[inventories/save] orphan header update error:", updOrphanErr);
      return NextResponse.json({ ok: false, error: updOrphanErr.message }, { status: 500 });
    }
  } else {
    if (!body.force_overwrite) {
      return NextResponse.json(
        {
          ok: false,
          code: "INVENTORY_ALREADY_EXISTS",
          error:
            "Esiste già un inventario per questa combinazione (PV/Categoria/Sottocategoria/Data). Per sovrascriverlo devi confermare esplicitamente.",
          existing_id: existingId,
        },
        { status: 409 }
      );
    }

    const { error: updErr } = await supabaseAdmin
      .from("inventories_headers")
      .update({ operatore, label: label_norm, updated_at: new Date().toISOString() } as any)
      .eq("id", existingId);

    if (updErr) {
      console.error("[inventories/save] header update error:", updErr);
      return NextResponse.json({ ok: false, error: updErr.message }, { status: 500 });
    }
  }

  const validItemIds = Array.from(
    new Set(
      rows
        .map((r) => (typeof r?.item_id === "string" ? r.item_id.trim() : ""))
        .filter((id) => isUuid(id))
    )
  );

  const volumeByItemId = new Map<string, number>();
  const itemsMeta: {
    id: string;
    code: string;
    description: string | null;
    volume_ml_per_unit: number | null;
    peso_kg: number | null;
    um: string | null;
  }[] = [];

  if (validItemIds.length > 0) {
    const { data: itemsData, error: itemsErr } = await supabaseAdmin
      .from("items")
      .select("id, code, description, volume_ml_per_unit, peso_kg, um")
      .in("id", validItemIds);

    if (itemsErr) {
      console.error("[inventories/save] items volume fetch error:", itemsErr);
      return NextResponse.json({ ok: false, error: itemsErr.message }, { status: 500 });
    }

    for (const it of itemsData || []) {
      const id = (it as any)?.id as string | undefined;
      const code = String((it as any)?.code ?? "").trim();
      const description = String((it as any)?.description ?? "").trim() || null;
      const v = Number((it as any)?.volume_ml_per_unit ?? 0);
      const pk = Number(String((it as any)?.peso_kg ?? "0").replace(",", "."));
      const um = String((it as any)?.um ?? "").trim() || null;

      if (id && isUuid(id)) {
        if (Number.isFinite(v) && v > 0) volumeByItemId.set(id, v);

        itemsMeta.push({
          id,
          code,
          description,
          volume_ml_per_unit: Number.isFinite(v) && v > 0 ? v : null,
          peso_kg: Number.isFinite(pk) && pk > 0 ? pk : null,
          um,
        });
      }
    }
  }

  const codeByItemId = new Map<string, string>();
  const descriptionByItemId = new Map<string, string | null>();
  for (const item of itemsMeta) {
    codeByItemId.set(item.id, item.code || item.id);
    descriptionByItemId.set(item.id, item.description);
  }

  const metaByItemId = new Map<
    string,
    {
      um: string | null;
      peso_kg: number | null;
      volume_ml_per_unit: number | null;
    }
  >();

  for (const item of itemsMeta) {
    metaByItemId.set(item.id, {
      um: item.um ?? null,
      peso_kg: item.peso_kg ?? null,
      volume_ml_per_unit: item.volume_ml_per_unit ?? null,
    });
  }

  let existingRowsForPreserveByItemId = new Map<
    string,
    { qty: number; qty_ml: number; qty_gr: number }
  >();

  if (alreadyExists) {
    let existingRowsPreserveQ = supabaseAdmin
      .from("inventories")
      .select("item_id, qty, qty_ml, qty_gr")
      .eq("pv_id", pv_id)
      .eq("inventory_date", dateOrNull);

    if (isRapid) existingRowsPreserveQ = existingRowsPreserveQ.eq("rapid_session_id", rapid_session_id);
    else existingRowsPreserveQ = existingRowsPreserveQ.is("rapid_session_id", null);

    if (category_id) existingRowsPreserveQ = existingRowsPreserveQ.eq("category_id", category_id);
    else existingRowsPreserveQ = existingRowsPreserveQ.is("category_id", null);

    if (subcategory_id) existingRowsPreserveQ = existingRowsPreserveQ.eq("subcategory_id", subcategory_id);
    else existingRowsPreserveQ = existingRowsPreserveQ.is("subcategory_id", null);

    const { data: existingRowsPreserveData, error: existingRowsPreserveErr } =
      await existingRowsPreserveQ;

    if (existingRowsPreserveErr) {
      console.error("[inventories/save] existing rows preserve read error:", existingRowsPreserveErr);
      return NextResponse.json(
        { ok: false, error: existingRowsPreserveErr.message },
        { status: 500 }
      );
    }

    existingRowsForPreserveByItemId = new Map(
      (existingRowsPreserveData || []).map((row: any) => [
        String(row?.item_id ?? "").trim(),
        {
          qty: Number(row?.qty ?? 0),
          qty_ml: Number(row?.qty_ml ?? 0),
          qty_gr: Number(row?.qty_gr ?? 0),
        },
      ])
    );
  }

  const byItem = new Map<string, any>();

  for (const r of rows) {
    if (!isUuid(r?.item_id)) continue;

    const itemId = r.item_id.trim();
    const volume = volumeByItemId.get(itemId) ?? 0;

    const qtyIn = clampInt((r as any).qty ?? 0);
    const qtyGrIn = clampGr((r as any).qty_gr ?? 0);

    const qtyMlInRaw = (r as any).qty_ml;
    const hasQtyMl =
      qtyMlInRaw !== undefined &&
      qtyMlInRaw !== null &&
      Number.isFinite(Number(qtyMlInRaw));
    const qtyMlIn = hasQtyMl ? clampInt(qtyMlInRaw) : null;

    const ml_mode = normMlMode((r as any).ml_mode);

    let rowToSave: any;

    if (volume > 0) {
      if (ml_mode === "mixed") {
        const qty_ml = qtyMlIn ?? 0;
        rowToSave = {
          pv_id,
          category_id,
          subcategory_id,
          rapid_session_id: isRapid ? rapid_session_id : null,
          item_id: itemId,
          qty: 0,
          qty_ml,
          qty_gr: 0,
          inventory_date: dateOrNull,
          created_by_username: session.username,
        };
      } else if (qtyMlIn !== null) {
        const qty_ml = qtyMlIn;
        const qty = clampInt(qtyIn);
        rowToSave = {
          pv_id,
          category_id,
          subcategory_id,
          rapid_session_id: isRapid ? rapid_session_id : null,
          item_id: itemId,
          qty,
          qty_ml,
          qty_gr: 0,
          inventory_date: dateOrNull,
          created_by_username: session.username,
        };
      } else {
        const existingPreserve = existingRowsForPreserveByItemId.get(itemId);

        if (existingPreserve) {
          rowToSave = {
            pv_id,
            category_id,
            subcategory_id,
            rapid_session_id: isRapid ? rapid_session_id : null,
            item_id: itemId,
            qty: clampInt(qtyIn),
            qty_ml: clampInt(existingPreserve.qty_ml ?? 0),
            qty_gr: 0,
            inventory_date: dateOrNull,
            created_by_username: session.username,
          };
        } else {
          const totalMl = clampInt(qtyIn);
          const qty = Math.floor(totalMl / volume);
          rowToSave = {
            pv_id,
            category_id,
            subcategory_id,
            rapid_session_id: isRapid ? rapid_session_id : null,
            item_id: itemId,
            qty: clampInt(qty),
            qty_ml: clampInt(totalMl),
            qty_gr: 0,
            inventory_date: dateOrNull,
            created_by_username: session.username,
          };
        }
      }
    } else {
      rowToSave = {
        pv_id,
        category_id,
        subcategory_id,
        rapid_session_id: isRapid ? rapid_session_id : null,
        item_id: itemId,
        qty: clampInt(qtyIn),
        qty_ml: 0,
        qty_gr: qtyGrIn,
        inventory_date: dateOrNull,
        created_by_username: session.username,
      };
    }

    byItem.set(itemId, rowToSave);
  }

  const incomingPreparedRows = Array.from(byItem.values());

  let payload = recountMode
  ? incomingPreparedRows
  : incomingPreparedRows.filter(
      (r: any) =>
        (Number(r.qty) || 0) > 0 ||
        (Number(r.qty_ml) || 0) > 0 ||
        (Number(r.qty_gr) || 0) > 0
    );

  let recountHistoryRows: RecountHistoryRow[] = [];
  let recountEventsPayload: any[] = [];
  let recountEventsUpsertPayload: any[] = [];

  if (alreadyExists) {
    let existingRowsQ = supabaseAdmin
      .from("inventories")
      .select("item_id, qty, qty_ml, qty_gr")
      .eq("pv_id", pv_id)
      .eq("inventory_date", dateOrNull);

    if (isRapid) existingRowsQ = existingRowsQ.eq("rapid_session_id", rapid_session_id);
    else existingRowsQ = existingRowsQ.is("rapid_session_id", null);

    if (category_id) existingRowsQ = existingRowsQ.eq("category_id", category_id);
    else existingRowsQ = existingRowsQ.is("category_id", null);

    if (subcategory_id) existingRowsQ = existingRowsQ.eq("subcategory_id", subcategory_id);
    else existingRowsQ = existingRowsQ.is("subcategory_id", null);

    const { data: existingRowsData, error: existingRowsErr } = await existingRowsQ;

    if (existingRowsErr) {
      console.error("[inventories/save] existing rows read error:", existingRowsErr);
      return NextResponse.json({ ok: false, error: existingRowsErr.message }, { status: 500 });
    }

    const existingRowsNormalized: NormalizedInventoryRow[] = (existingRowsData || []).map((r: any) => {
      const itemId = String(r?.item_id ?? "").trim();
      const meta = metaByItemId.get(itemId);

      return {
        item_id: itemId,
        qty: Number(r?.qty ?? 0),
        qty_gr: Number(r?.qty_gr ?? 0),
        qty_ml: Number(r?.qty_ml ?? 0),
        um: meta?.um ?? null,
        peso_kg: meta?.peso_kg ?? null,
        volume_ml_per_unit: meta?.volume_ml_per_unit ?? null,
      };
    });

    const existingByItemId = new Map<string, NormalizedInventoryRow>();
    for (const row of existingRowsNormalized) {
      if (!row.item_id) continue;
      existingByItemId.set(row.item_id, row);
    }

    if (recountMode) {
      // Fotografia di TUTTI gli articoli effettivamente ricontati, anche
      // quelli rimasti invariati: una riconta a zero e una verifica valida.
      recountHistoryRows = incomingPreparedRows.map((r: any) => {
        const itemId = String(r?.item_id ?? "").trim();
        const meta = metaByItemId.get(itemId);
        const oldRow = existingByItemId.get(itemId);
        const newRow: NormalizedInventoryRow = {
          item_id: itemId,
          qty: Number(r?.qty ?? 0),
          qty_gr: Number(r?.qty_gr ?? 0),
          qty_ml: Number(r?.qty_ml ?? 0),
          um: meta?.um ?? null,
          peso_kg: meta?.peso_kg ?? null,
          volume_ml_per_unit: meta?.volume_ml_per_unit ?? null,
        };
        return {
          item_id: itemId,
          item_code: codeByItemId.get(itemId) || itemId,
          description: descriptionByItemId.get(itemId) ?? null,
          um: meta?.um ?? null,
          old_qty: Number(oldRow?.qty ?? 0),
          old_qty_gr: Number(oldRow?.qty_gr ?? 0),
          old_qty_ml: Number(oldRow?.qty_ml ?? 0),
          new_qty: newRow.qty,
          new_qty_gr: newRow.qty_gr,
          new_qty_ml: newRow.qty_ml,
          qty_inventory: computeEffectiveInventoryValue(newRow),
        };
      });

      recountEventsPayload = incomingPreparedRows
        .map((r: any) => {
          const itemId = String(r?.item_id ?? "").trim();
          const meta = metaByItemId.get(itemId);

          const normalizedIncoming: NormalizedInventoryRow = {
            item_id: itemId,
            qty: Number(r?.qty ?? 0),
            qty_gr: Number(r?.qty_gr ?? 0),
            qty_ml: Number(r?.qty_ml ?? 0),
            um: meta?.um ?? null,
            peso_kg: meta?.peso_kg ?? null,
            volume_ml_per_unit: meta?.volume_ml_per_unit ?? null,
          };
          const oldRow = existingByItemId.get(normalizedIncoming.item_id) ?? null;
          if (!rowChanged(oldRow, normalizedIncoming)) return null;

          const itemCode =
            codeByItemId.get(normalizedIncoming.item_id) || normalizedIncoming.item_id;

          return {
            inventory_header_id: existingId,
            pv_id,
            inventory_date: dateOrNull,
            category_id,
            subcategory_id,
            rapid_session_id: isRapid ? rapid_session_id : null,
            label: label_norm,
            item_id: normalizedIncoming.item_id,
            item_code: itemCode,

            old_qty: Number(oldRow?.qty ?? 0),
            old_qty_gr: Number(oldRow?.qty_gr ?? 0),
            old_qty_ml: Number(oldRow?.qty_ml ?? 0),

            new_qty: Number(normalizedIncoming.qty ?? 0),
            new_qty_gr: Number(normalizedIncoming.qty_gr ?? 0),
            new_qty_ml: Number(normalizedIncoming.qty_ml ?? 0),

            created_by_username: session.username,
          };
        })
        .filter(Boolean) as any[];

      if (recountEventsPayload.length > 0) {
        const recountItemIds = Array.from(
          new Set(
            recountEventsPayload
              .map((r: any) => String(r?.item_id ?? "").trim())
              .filter((id: string) => !!id)
          )
        );

        const { data: existingRecountRows, error: existingRecountErr } = await supabaseAdmin
          .from("inventory_recount_events")
          .select("inventory_header_id, item_id, old_qty, old_qty_gr, old_qty_ml")
          .eq("inventory_header_id", existingId)
          .in("item_id", recountItemIds);

        if (existingRecountErr) {
          console.error("[inventories/save] existing recount rows read error:", existingRecountErr);
          return NextResponse.json({ ok: false, error: existingRecountErr.message }, { status: 500 });
        }

        const existingRecountByItemId = new Map<string, any>();
        for (const row of existingRecountRows || []) {
          const itemId = String((row as any)?.item_id ?? "").trim();
          if (!itemId) continue;
          existingRecountByItemId.set(itemId, row);
        }

        recountEventsUpsertPayload = recountEventsPayload.map((eventRow: any) => {
          const existingRecount = existingRecountByItemId.get(String(eventRow.item_id).trim());

          if (!existingRecount) {
            return eventRow;
          }

          return {
            ...eventRow,
            old_qty: Number((existingRecount as any)?.old_qty ?? eventRow.old_qty ?? 0),
            old_qty_gr: Number((existingRecount as any)?.old_qty_gr ?? eventRow.old_qty_gr ?? 0),
            old_qty_ml: Number((existingRecount as any)?.old_qty_ml ?? eventRow.old_qty_ml ?? 0),
          };
        });
      }
    }

    const mergedRows = mergePartialRecount({
      existingRows: existingRowsNormalized,
      incomingRows: incomingPreparedRows.map((r: any) => ({
        item_id: String(r?.item_id ?? "").trim(),
        qty: Number(r?.qty ?? 0),
        qty_gr: Number(r?.qty_gr ?? 0),
        qty_ml: Number(r?.qty_ml ?? 0),
        um: null,
        peso_kg: null,
        volume_ml_per_unit: null,
      })),
    });

    payload = mergedRows.map((r) => ({
      pv_id,
      category_id,
      subcategory_id,
      rapid_session_id: isRapid ? rapid_session_id : null,
      item_id: r.item_id,
      qty: r.qty,
      qty_ml: r.qty_ml,
      qty_gr: r.qty_gr,
      inventory_date: dateOrNull,
      created_by_username: session.username,
    }));

    let delQ = supabaseAdmin
      .from("inventories")
      .delete()
      .eq("pv_id", pv_id)
      .eq("inventory_date", dateOrNull);

    if (isRapid) delQ = delQ.eq("rapid_session_id", rapid_session_id);
    else delQ = delQ.is("rapid_session_id", null);

    if (category_id) delQ = delQ.eq("category_id", category_id);
    else delQ = delQ.is("category_id", null);

    if (subcategory_id) delQ = delQ.eq("subcategory_id", subcategory_id);
    else delQ = delQ.is("subcategory_id", null);

    const { error: delErr } = await delQ;
    if (delErr) {
      console.error("[inventories/save] rows delete error:", delErr);
      return NextResponse.json({ ok: false, error: delErr.message }, { status: 500 });
    }
  }

  let invalidatedProgressiviSnapshots = 0;

  if (payload.length === 0) {
    if (alreadyExists && recountMode && recountEventsUpsertPayload.length > 0) {
      const { error: recountErr } = await supabaseAdmin
        .from("inventory_recount_events")
        .upsert(recountEventsUpsertPayload, {
          onConflict: "inventory_header_id,item_id",
        });

      if (recountErr) {
        console.error("[inventories/save] recount events upsert error:", recountErr);
        return NextResponse.json({ ok: false, error: recountErr.message }, { status: 500 });
      }

      try {
        if (!recountMode) {
          invalidatedProgressiviSnapshots = await invalidateProgressiviSnapshots(existingId);
        }
      } catch (e: any) {
        console.error("[inventories/save] progressivi snapshot invalidate error:", e);
        return NextResponse.json(
          { ok: false, error: e?.message || "Errore invalidazione snapshot report progressivi" },
          { status: 500 }
        );
      }
    }

    if (!alreadyExists && !orphanHeaderExists) {
      return NextResponse.json(
        { ok: false, error: "Nessuna riga valida (tutte a 0)" },
        { status: 400 }
      );
    }

    let recountHistoryId: string | null = null;
    let recountHistoryWarning: string | null = null;
    if (alreadyExists && recountMode && recountHistoryRows.length > 0) {
      try {
        recountHistoryId = await saveRecountHistory({
          pvId: pv_id,
          headerId: existingId,
          categoryId: category_id,
          subcategoryId: subcategory_id,
          inventoryDate: dateOrNull,
          username: session.username,
          rows: recountHistoryRows,
        });
      } catch (e: any) {
        console.error("[inventories/save] storico riconta fallito", e);
        recountHistoryWarning = `Inventario salvato, ma storico riconta non registrato: ${e?.message || "errore"}`;
      }
    }

    return NextResponse.json({
      ok: true,
      saved: 0,
      pv_id,
      operatore,
      enforced_pv: session.role === "punto_vendita",
      overwritten: alreadyExists,
      partial_merge: alreadyExists,
      recount_mode: recountMode,
      recount_events_saved: recountMode ? recountEventsUpsertPayload.length : 0,
      recount_history_id: recountHistoryId,
      ...(recountHistoryWarning ? { warning: recountHistoryWarning } : {}),
      invalidated_progressivi_snapshots: invalidatedProgressiviSnapshots,
      label: label_norm,
      ...(orphanHeaderExists ? { recovered_orphan_header: true } : {}),
    });
  }

  const { error: insRowsErr } = await supabaseAdmin
    .from("inventories")
    .insert(payload as any);

  if (insRowsErr) {
    console.error("[inventories/save] rows insert error:", insRowsErr);
    return NextResponse.json({ ok: false, error: insRowsErr.message }, { status: 500 });
  }

  if (alreadyExists && recountMode && recountEventsUpsertPayload.length > 0) {
    const { error: recountErr } = await supabaseAdmin
      .from("inventory_recount_events")
      .upsert(recountEventsUpsertPayload, {
        onConflict: "inventory_header_id,item_id",
      });

    if (recountErr) {
      console.error("[inventories/save] recount events upsert error:", recountErr);
      return NextResponse.json({ ok: false, error: recountErr.message }, { status: 500 });
    }

    try {
      if (!recountMode) {
        invalidatedProgressiviSnapshots = await invalidateProgressiviSnapshots(existingId);
      }
    } catch (e: any) {
      console.error("[inventories/save] progressivi snapshot invalidate error:", e);
      return NextResponse.json(
        { ok: false, error: e?.message || "Errore invalidazione snapshot report progressivi" },
        { status: 500 }
      );
    }
  }

  let deposit_sync: any = null;
  let warning: string | null = null;
  let recountHistoryId: string | null = null;
  let initialHistoryId: string | null = null;

  // Iniziale solo al primo salvataggio delle righe, non a una riconta o
  // sovrascrittura. Consideriamo anche una intestazione orfana recuperata:
  // l'header puo' esistere prima del primo salvataggio effettivo.
  const initialHeaderId = !alreadyExists && !recountMode
    ? (newInventoryHeaderId ?? (orphanHeaderExists ? existingId : null))
    : null;

  if (initialHeaderId) {
    try {
      const manualInventory = await isManualInitialInventory(category_id, label_norm);
      if (manualInventory) {
        const initialRows: InitialHistoryRow[] = payload.map((r: any) => {
          const itemId = String(r.item_id);
          const meta = metaByItemId.get(itemId);
          const normalized: NormalizedInventoryRow = {
            item_id: itemId,
            qty: Number(r.qty ?? 0),
            qty_gr: Number(r.qty_gr ?? 0),
            qty_ml: Number(r.qty_ml ?? 0),
            um: meta?.um ?? null,
            peso_kg: meta?.peso_kg ?? null,
            volume_ml_per_unit: meta?.volume_ml_per_unit ?? null,
          };
          return {
            item_id: itemId,
            item_code: codeByItemId.get(itemId) || itemId,
            description: descriptionByItemId.get(itemId) ?? null,
            um: normalized.um,
            qty_inventory: computeEffectiveInventoryValue(normalized),
            new_qty: normalized.qty,
            new_qty_gr: normalized.qty_gr,
            new_qty_ml: normalized.qty_ml,
          };
        });
        initialHistoryId = await saveInitialInventoryHistory({
          pvId: pv_id,
          headerId: initialHeaderId,
          categoryId: category_id,
          subcategoryId: subcategory_id,
          inventoryDate: dateOrNull,
          username: session.username,
          rows: initialRows,
        });
      }
    } catch (e: any) {
      console.error("[inventories/save] storico inventario iniziale fallito", e);
      warning = `Inventario salvato, ma storico iniziale non registrato: ${e?.message || "errore"}`;
    }
  }

  // Solo dopo il salvataggio operativo: non registrare ricontate mai applicate.
  // Un eventuale errore nello storico viene riportato come WARNING, non come
  // fallimento dell'inventario gia salvato (che indurrebbe a ripeterlo).
  if (alreadyExists && recountMode && recountHistoryRows.length > 0) {
    try {
      recountHistoryId = await saveRecountHistory({
        pvId: pv_id,
        headerId: existingId,
        categoryId: category_id,
        subcategoryId: subcategory_id,
        inventoryDate: dateOrNull,
        username: session.username,
        rows: recountHistoryRows,
      });
    } catch (e: any) {
      console.error("[inventories/save] storico riconta fallito", e);
      warning = `Inventario salvato, ma storico riconta non registrato: ${e?.message || "errore"}`;
    }
  }

  try {
    deposit_sync = await syncPvStockFromInventory({
      pv_id,
      items_meta: itemsMeta,
      inventory_rows: payload.map((r: any) => ({
        item_id: String(r.item_id),
        qty: Number(r.qty) || 0,
        qty_ml: Number(r.qty_ml) || 0,
        qty_gr: Number(r.qty_gr) || 0,
      })),
    });
  } catch (e: any) {
    console.error("[inventories/save] PV-STOCK sync error:", e);
    const depositWarning = `Inventario salvato, ma aggiornamento deposito PV-STOCK fallito: ${
      e?.message || "errore"
    }`;
    warning = warning ? `${warning} | ${depositWarning}` : depositWarning;
  }

  return NextResponse.json({
    ok: true,
    saved: payload.length,
    pv_id,
    operatore,
    enforced_pv: session.role === "punto_vendita",
    overwritten: alreadyExists,
    partial_merge: alreadyExists || undefined,
    recount_mode: recountMode,
    recount_events_saved: recountMode ? recountEventsUpsertPayload.length : 0,
    recount_history_id: recountHistoryId,
    initial_history_id: initialHistoryId,
    invalidated_progressivi_snapshots: invalidatedProgressiviSnapshots,
    label: label_norm,
    ...(orphanHeaderExists ? { recovered_orphan_header: true } : {}),
    ...(deposit_sync ? { deposit_sync } : {}),
    ...(warning ? { warning } : {}),
  });
}


















