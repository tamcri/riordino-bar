// app/api/inventories/compare/route.ts
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";
import {
  buildInventoryCompareXlsx,
  parseGestionaleXlsx,
  buildCompareLines,
} from "@/lib/excel/inventoryCompare";

export const runtime = "nodejs";

function isUuid(v: string | null) {
  if (!v) return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    v.trim()
  );
}

function isIsoDate(v: string | null) {
  if (!v) return false;
  return /^\d{4}-\d{2}-\d{2}$/.test(v.trim());
}

function normNullParam(v: any): string | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (s.toLowerCase() === "null") return null;
  if (s.toLowerCase() === "undefined") return null;
  return s;
}

function normUuidParam(v: any): string | null {
  const s = normNullParam(v);
  if (!s) return null;
  return isUuid(s) ? s : null;
}

function normCode(v: any) {
  const raw = String(v ?? "").trim();
  if (!raw) return "";
  const firstToken = raw.split(/\s+/)[0] || "";
  return firstToken.trim().toUpperCase().replace(/\s+/g, "");
}

// Storico append-only: ogni comparazione registra il file gestionale e il risultato.
// Se una scrittura fallisce, elimina solo i record creati in questo tentativo.
async function saveCompareHistory(args: {
  pvId: string;
  headerId: string;
  categoryId: string | null;
  subcategoryId: string | null;
  inventoryDate: string;
  username: string;
  filename: string;
  gestionaleMap: Map<string, number>;
  gestionaleDescMap: Map<string, string>;
  compareLines: ReturnType<typeof buildCompareLines>;
  itemIdByCode: Map<string, string>;
  isVerification: boolean;
}) {
  let uploadId: string | null = null;
  let checkId: string | null = null;

  // Limita la dimensione delle singole richieste a Supabase.
  const insertInBatches = async (table: string, rows: Record<string, unknown>[]) => {
    for (let i = 0; i < rows.length; i += 250) {
      const { error } = await supabaseAdmin.from(table).insert(rows.slice(i, i + 250));
      if (error) throw new Error(`${table}: ${error.message}`);
    }
  };

  try {
    const managementRows = Array.from(args.gestionaleMap.entries())
      .filter(([code]) => !!normCode(code))
      .map(([code, qty], i) => ({
        row_number: i + 1,
        item_id: args.itemIdByCode.get(normCode(code)) ?? null,
        item_code: normCode(code),
        description: args.gestionaleDescMap.get(code) ?? args.gestionaleDescMap.get(normCode(code)) ?? null,
        qty_gestionale: qty,
        raw_data: { source: "compara" },
      }));

    const { data: upload, error: uploadError } = await supabaseAdmin
      .from("stock_history_uploads")
      .insert({
        pv_id: args.pvId,
        inventory_header_id: args.headerId,
        category_id: args.categoryId,
        subcategory_id: args.subcategoryId,
        reference_date: args.inventoryDate,
        uploaded_by_username: args.username,
        source_type: "compara",
        original_filename: args.filename,
        row_count: managementRows.length,
      })
      .select("id")
      .single();
    if (uploadError || !upload?.id) throw new Error(`stock_history_uploads: ${uploadError?.message ?? "ID mancante"}`);
    uploadId = String(upload.id);

    await insertInBatches("stock_history_upload_rows", managementRows.map(row => ({
      ...row,
      upload_id: uploadId,
    })));

    // Non dedurre la completezza dalla categoria (es. Tabacchi):
    // un file gestionale puo contenere articoli non fisicamente contati.
    // Senza una dichiarazione esplicita di conteggio completo, classifichiamo
    // il confronto come parziale quando manca almeno un articolo gestionale.
    const countedCodes = new Set(
      args.compareLines
        .filter((line) => line.foundInInventory)
        .map((line) => normCode(line.code))
        .filter(Boolean)
    );
    const managementCodes = new Set(managementRows.map((row) => row.item_code));
    const hasMissingManagementCount = Array.from(managementCodes).some(
      (code) => !countedCodes.has(code)
    );
    const isComplete = countedCodes.size > 0 && !hasMissingManagementCount;

    const { data: check, error: checkError } = await supabaseAdmin
      .from("stock_history_checks")
      .insert({
        pv_id: args.pvId,
        inventory_header_id: args.headerId,
        upload_id: uploadId,
        category_id: args.categoryId,
        subcategory_id: args.subcategoryId,
        inventory_date: args.inventoryDate,
        checked_by_username: args.username,
        check_type: args.isVerification ? "verification" : "initial",
        // Un inventario e completo solo quando tutti gli articoli del file
        // gestionale risultano effettivamente contati.
        scope_type: isComplete ? "complete" : "partial",
      })
      .select("id")
      .single();
    if (checkError || !check?.id) throw new Error(`stock_history_checks: ${checkError?.message ?? "ID mancante"}`);
    checkId = String(check.id);

    await insertInBatches("stock_history_check_rows", args.compareLines.map((line, i) => {
      const wasCounted = line.foundInInventory;
      const price = line.prezzoVenditaEur;
      const validPrice = price !== null && price !== undefined && Number.isFinite(Number(price));
      return {
        check_id: checkId,
        row_number: i + 1,
        item_id: args.itemIdByCode.get(normCode(line.code)) ?? null,
        item_code: normCode(line.code),
        description: line.description || null,
        um: line.volumeMlPerUnit ? "ML" : "PZ",
        prezzo_vendita_eur: validPrice ? Number(price) : null,
        was_counted: wasCounted,
        // Un articolo assente dal conteggio non ha quantita inventariata = 0:
        // la quantita e NULL per distinguere assente da contato a zero.
        qty_inventory: wasCounted ? line.qtyInventory : null,
        qty_gestionale: line.foundInGestionale ? line.qtyGestionale : null,
        carico_non_registrato: 0,
        // Non attribuire ammanchi agli articoli non contati.
        // Le loro giacenze gestionali restano consultabili nello storico.
        difference_qty: wasCounted ? line.diff : null,
        difference_value_eur: wasCounted && validPrice ? line.diff * Number(price) : null,
      };
    }));
  } catch (error) {
    // Cleanup best-effort: non tocca i caricamenti e i confronti precedenti.
    if (checkId) {
      await supabaseAdmin.from("stock_history_check_rows").delete().eq("check_id", checkId);
      await supabaseAdmin.from("stock_history_checks").delete().eq("id", checkId);
    }
    if (uploadId) {
      await supabaseAdmin.from("stock_history_upload_rows").delete().eq("upload_id", uploadId);
      await supabaseAdmin.from("stock_history_uploads").delete().eq("id", uploadId);
    }
    throw error;
  }
}

export async function POST(req: Request) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);

  if (!session || !["admin", "amministrativo"].includes(session.role)) {
    return NextResponse.json({ ok: false, error: "Non autorizzato" }, { status: 401 });
  }

  let access;
  try {
    access = await resolvePvAccess(session);
  } catch (error) {
    const message = error instanceof Error ? error.message : "UNAUTHORIZED";
    return NextResponse.json({ ok: false, error: message }, { status: message === "UNAUTHORIZED" ? 401 : 500 });
  }
  // Le API inventario e progressivi sono riservate ai profili standard.
  if (access.profile !== "standard") {
    return NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json(
      { ok: false, error: "Richiesta non valida (form-data mancante)" },
      { status: 400 }
    );
  }

  const file = form.get("file");
  const requestedHeaderId = normNullParam(form.get("inventory_header_id"));
  const inventory_header_id = normUuidParam(requestedHeaderId);
  const pv_id = String(form.get("pv_id") ?? "").trim();

  const category_id = normNullParam(form.get("category_id"));
  const subcategory_id = normNullParam(form.get("subcategory_id"));
  const inventory_date = String(form.get("inventory_date") ?? "").trim();

  if (!inventory_header_id) {
    return NextResponse.json(
      { ok: false, error: requestedHeaderId ? "inventory_header_id non valido" : "inventory_header_id obbligatorio per evitare confronti tra sessioni diverse" },
      { status: 400 }
    );
  }

  if (!(file instanceof File)) {
    return NextResponse.json(
      { ok: false, error: "File Excel mancante (campo 'file')" },
      { status: 400 }
    );
  }

  if (!isUuid(pv_id)) {
    return NextResponse.json({ ok: false, error: "pv_id non valido" }, { status: 400 });
  }

  if (category_id !== null && !isUuid(category_id)) {
    return NextResponse.json({ ok: false, error: "category_id non valido" }, { status: 400 });
  }

  if (subcategory_id && !isUuid(subcategory_id)) {
    return NextResponse.json({ ok: false, error: "subcategory_id non valido" }, { status: 400 });
  }

  if (!isIsoDate(inventory_date)) {
    return NextResponse.json(
      { ok: false, error: "inventory_date non valida (YYYY-MM-DD)" },
      { status: 400 }
    );
  }

  try {
    await requirePvAccess(access, pv_id, "read");
  } catch (error) {
    const message = error instanceof Error ? error.message : "FORBIDDEN";
    if (message === "FORBIDDEN" || message === "UNAUTHORIZED") {
      return NextResponse.json({ ok: false, error: message }, { status: message === "FORBIDDEN" ? 403 : 401 });
    }
    throw error;
  }
  // L'header richiesto è l'unica fonte autorevole per scegliere la sessione.
  const { data: currentHeader, error: currentHeaderError } = await supabaseAdmin
    .from("inventories_headers")
    .select("id, pv_id, inventory_date, operatore, category_id, subcategory_id, rapid_session_id, label")
    .eq("id", inventory_header_id)
    .maybeSingle();

  if (currentHeaderError) {
    return NextResponse.json({ ok: false, error: currentHeaderError.message }, { status: 500 });
  }
  if (!currentHeader || String(currentHeader.pv_id) !== pv_id || String(currentHeader.inventory_date) !== inventory_date) {
    return NextResponse.json({ ok: false, error: "Inventario non trovato per il PV e la data selezionati" }, { status: 404 });
  }
  if ((currentHeader.category_id ?? null) !== category_id ||
      (currentHeader.subcategory_id ?? null) !== subcategory_id) {
    return NextResponse.json(
      { ok: false, error: "Categoria o sottocategoria non corrispondente all'inventario selezionato. Aggiorna la pagina." },
      { status: 409 }
    );
  }
  const requestedRapidSessionId = normNullParam(form.get("rapid_session_id"));
  if (requestedRapidSessionId && requestedRapidSessionId !== currentHeader.rapid_session_id) {
    return NextResponse.json({ ok: false, error: "Sessione Rapida non corrispondente all'inventario" }, { status: 409 });
  }

  // Comparazioni vietate sugli inventari chiusi.
  const { data: closure, error: closureError } = await supabaseAdmin
    .from("inventory_closures").select("inventory_header_id")
    .eq("inventory_header_id", inventory_header_id).maybeSingle();
  if (closureError) return NextResponse.json({ ok: false, error: closureError.message }, { status: 500 });
  if (closure) return NextResponse.json({ ok: false, error: "Inventario chiuso" }, { status: 409 });

  const { data: openRecounts, error: openRecountsError } = await supabaseAdmin
    .from("inventory_recount_requests").select("id")
    .eq("inventory_header_id", inventory_header_id)
    .in("status", ["pending", "in_progress"]).limit(1);
  if (openRecountsError) return NextResponse.json({ ok: false, error: openRecountsError.message }, { status: 500 });
  if (openRecounts?.length) return NextResponse.json({ ok: false, error: "Riconta ancora aperta: attendi la conferma del PV prima di caricare TeamSystem" }, { status: 409 });

  // Le sessioni Rapide possono avere una categoria: non usare category_id === null.
  // Il caso categoria NULL, sessione NULL resta supportato come inventario storico.
  const isRapid = !!currentHeader.rapid_session_id || currentHeader.category_id === null;

  let gestionaleMap: Map<string, number>;
  let gestionaleDescMap: Map<string, string>;

  try {
    const ab = await file.arrayBuffer();
    const parsedGestionale = await parseGestionaleXlsx(ab);
    gestionaleMap = parsedGestionale.qtyMap;
    gestionaleDescMap = parsedGestionale.descMap;
  } catch (e: any) {
    return NextResponse.json(
      { ok: false, error: e?.message || "Errore lettura Excel gestionale" },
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

    categoryName = catRes.data?.name ?? "";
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

    subcategoryName = subRes.data?.name ?? "";
  }

  const pvLabel = pvRes.data ? `${pvRes.data.code} — ${pvRes.data.name}` : pv_id;

  const operatore = String(currentHeader?.operatore ?? "").trim() || "—";

  const currentHeaderCategoryId = (currentHeader?.category_id ?? null) as string | null;
  const currentHeaderSubcategoryId = (currentHeader?.subcategory_id ?? null) as string | null;
  const currentHeaderRapidSessionId = (currentHeader?.rapid_session_id ?? null) as string | null;
  const currentHeaderLabel = String(currentHeader?.label ?? "").trim();

  if (isRapid && !currentHeaderCategoryId && currentHeaderLabel) {
    categoryName = currentHeaderLabel;
  }

  let q = supabaseAdmin
    .from("inventories")
    .select(`
      item_id,
      qty,
      qty_gr,
      qty_ml,
      rapid_session_id,
      category_id,
      subcategory_id,
      items:items!left(
        code,
        description,
        um,
        prezzo_vendita_eur,
        volume_ml_per_unit,
        category_id,
        subcategory_id,
        categories:categories(name),
        subcategories:subcategories(name)
      )
    `)
    .eq("pv_id", pv_id)
    .eq("inventory_date", inventory_date);

  // Separa SEMPRE le sessioni: nessuna inclusione di righe rapid_session_id IS NULL
  // quando l'header ha un rapid_session_id.
  if (currentHeaderRapidSessionId) {
    q = q.eq("rapid_session_id", currentHeaderRapidSessionId);
  } else {
    q = q.is("rapid_session_id", null);
  }

  if (currentHeaderCategoryId) q = q.eq("category_id", currentHeaderCategoryId);
  else q = q.is("category_id", null);

  // Come nella versione originale, il Rapido puo comprendere sottocategorie diverse.
  // La sua identita e garantita dal rapid_session_id, non dalla sottocategoria.
  if (!isRapid) {
    if (currentHeaderSubcategoryId) q = q.eq("subcategory_id", currentHeaderSubcategoryId);
    else q = q.is("subcategory_id", null);
  }

  // Legge tutte le righe: PostgREST puo' limitare implicitamente la prima pagina.
  q=q.order("id",{ascending:true});
  const invRows: any[] = [];
  for (let offset=0;offset<100000;offset+=500) {
    const { data, error } = await q.range(offset,offset+499);
    if (error) return NextResponse.json({ ok:false,error:error.message },{status:500});
    invRows.push(...(data || []));
    if ((data || []).length<500) break;
    if (offset+500>=100000) return NextResponse.json({ok:false,error:"Inventario troppo grande"},{status:409});
  }

  let inventoryLines = invRows.map((r: any) => ({
    item_id: String(r?.item_id ?? ""),
    code: r?.items?.code ?? "",
    description: r?.items?.description ?? "",
    qty: Number(r?.qty ?? 0),
    qty_gr: Number(r?.qty_gr ?? 0),
    qty_ml: Number(r?.qty_ml ?? 0),
    um: String(r?.items?.um ?? "PZ"),
    prezzo_vendita_eur: r?.items?.prezzo_vendita_eur ?? null,
    volume_ml_per_unit: r?.items?.volume_ml_per_unit ?? null,
    category_name: r?.items?.categories?.name ?? null,
    subcategory_name: r?.items?.subcategories?.name ?? null,
  }));

  const allItems: any[] = [];
  for (let offset=0;offset<100000;offset+=500) {
    const { data, error } = await supabaseAdmin.from("items")
      .select("id, code, description, prezzo_vendita_eur, volume_ml_per_unit, um")
      .order("id", {ascending:true}).range(offset,offset+499);
    if (error) return NextResponse.json({ok:false,error:error.message},{status:500});
    allItems.push(...(data || []));
    if ((data || []).length<500) break;
    if (offset+500>=100000) return NextResponse.json({ok:false,error:"Catalogo articoli troppo grande"},{status:409});
  }

  const priceMap = new Map<string, number>();
  const itemIdByCode = new Map<string, string>();

  for (const item of allItems ?? []) {
    const code = normCode((item as any)?.code);
    if (!code) continue;
    if ((item as any)?.id) itemIdByCode.set(code, String((item as any).id));

    const prezzo = (item as any)?.prezzo_vendita_eur;
    if (prezzo === null || prezzo === undefined || prezzo === "") continue;

    priceMap.set(code, Number(prezzo));
  }

  // L'ultimo risultato NON approvato di ciascun articolo sostituisce la quantità
  // soltanto in memoria per questo confronto; 'inventories' resta invariato.
  let isVerification = false;
  const { data: completedRequests, error: completedError } = await supabaseAdmin
    .from("inventory_recount_requests")
    .select("id, completed_at")
    .eq("inventory_header_id", inventory_header_id)
    .eq("status", "completed")
    .order("completed_at", { ascending: false }).limit(2000);
  if (completedError) return NextResponse.json({ ok: false, error: completedError.message }, { status: 500 });
  if ((completedRequests?.length ?? 0) === 2000) return NextResponse.json({ ok: false, error: "Troppe richieste riconta: contattare assistenza" }, { status: 409 });
  if (completedRequests?.length) {
    const requestIds = completedRequests.map(r => String(r.id));
    const pendingRows: Array<{ request_id: string; item_id: string; qty_counted: number; qty_gr_counted: number; qty_ml_counted: number; counted_at: string }> = [];
    for (let i = 0; i < requestIds.length; i += 100) {
      for (let offset=0;offset<30000;offset+=500) {
        const { data, error } = await supabaseAdmin.from("inventory_recount_request_items")
          .select("request_id,item_id,qty_counted,qty_gr_counted,qty_ml_counted,counted_at")
          .in("request_id", requestIds.slice(i, i + 100)).is("applied_at", null)
          .order("counted_at",{ascending:false}).order("id",{ascending:false}).range(offset,offset+499);
        if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
        pendingRows.push(...((data || []) as typeof pendingRows));
        if ((data || []).length<500) break;
        if (offset+500>=30000) return NextResponse.json({ok:false,error:"Troppe righe riconta da verificare"},{status:409});
      }
    }
    const newest = new Map<string, typeof pendingRows[number]>();
    pendingRows.sort((a,b) => String(b.counted_at || "").localeCompare(String(a.counted_at || "")) || String(b.request_id).localeCompare(String(a.request_id)));
    for (const r of pendingRows) if (!newest.has(r.item_id)) newest.set(r.item_id, r);
    const itemsById = new Map((allItems || []).map((r:any) => [String(r.id),r]));
    isVerification = newest.size > 0;
    for (const r of newest.values()) {
      const item:any = itemsById.get(r.item_id);
      if (!item) return NextResponse.json({ ok: false, error: `Articolo ricontato mancante in anagrafica: ${r.item_id}` }, { status: 409 });
      const code = normCode(item.code);
      const row = inventoryLines.find(x => normCode(x.code) === code);
      if (row) {
        row.qty = Number(r.qty_counted);
        row.qty_gr = Number(r.qty_gr_counted);
        row.qty_ml = Number(r.qty_ml_counted);
      } else {
        inventoryLines.push({
          item_id: r.item_id, code, description: String(item.description || ""),
          qty: Number(r.qty_counted), qty_gr: Number(r.qty_gr_counted), qty_ml: Number(r.qty_ml_counted),
          um: String(item.um || "PZ"),
          prezzo_vendita_eur: item.prezzo_vendita_eur ?? null,
          volume_ml_per_unit: item.volume_ml_per_unit ?? null,
          category_name: null, subcategory_name: null,
        });
      }
    }
  }

  const normalizedInventoryLabel = currentHeaderLabel.toLowerCase().trim();
  const normalizedCategoryName = String(categoryName || "").toLowerCase().trim();

  const isTabacchi =
    normalizedInventoryLabel.includes("tabacc") ||
    normalizedCategoryName.includes("tabacc");

  const isGrattaEVinci =
    normalizedInventoryLabel.includes("gratta e vinci") ||
    normalizedInventoryLabel.includes("gratta&vinci") ||
    normalizedInventoryLabel.includes("grattaevinci") ||
    normalizedCategoryName.includes("gratta e vinci") ||
    normalizedCategoryName.includes("gratta&vinci") ||
    normalizedCategoryName.includes("grattaevinci");

  const isFullCompareCategory = isTabacchi || isGrattaEVinci;

  // In rapido, per Tabacchi e Gratta e Vinci il confronto deve essere bidirezionale:
  // - articoli presenti solo nel gestionale
  // - articoli presenti solo nell'inventario
  // Per le altre modalità manteniamo il comportamento precedente.
  if (isRapid && !isFullCompareCategory) {
    const gestionaleCodes = new Set(Array.from(gestionaleMap.keys()).map(normCode));

    inventoryLines = inventoryLines.filter((l) => {
      const codeNorm = normCode(l.code);
      if (!codeNorm) return false;
      return gestionaleCodes.has(codeNorm);
    });
  }

  const compareLines = isFullCompareCategory
    ? buildCompareLines(inventoryLines, gestionaleMap, {
        descMap: gestionaleDescMap,
        priceMap,
      })
    : buildCompareLines(inventoryLines, gestionaleMap, {
        onlyInventory: true,
        descMap: gestionaleDescMap,
        priceMap,
      });

  const xlsx = await buildInventoryCompareXlsx(
    {
      inventoryDate: inventory_date,
      operatore,
      pvLabel,
      categoryName,
      subcategoryName,
    },
    compareLines
  );

  // Salva entrambi i lati della comparazione prima di restituire l'Excel.
  // In caso di errore mostriamo un errore, evitando falsi successi dello storico.
  try {
    await saveCompareHistory({
      pvId: pv_id,
      headerId: inventory_header_id,
      categoryId: currentHeaderCategoryId,
      subcategoryId: currentHeaderSubcategoryId,
      inventoryDate: inventory_date,
      username: String(session.username ?? ""),
      filename: file.name,
      gestionaleMap,
      gestionaleDescMap,
      compareLines,
      itemIdByCode,
      isVerification,
    });
  } catch (e: any) {
    console.error("[inventories/compare] storico non salvato", e);
    return NextResponse.json(
      { ok: false, error: `Comparazione calcolata ma storico non salvato: ${e?.message ?? "errore sconosciuto"}` },
      { status: 500 }
    );
  }

  const filename = `confronto_inventario_${pvRes.data?.code ?? "PV"}_${inventory_date}.xlsx`;
  const bytes = new Uint8Array(xlsx);

  return new NextResponse(bytes, {
    status: 200,
    headers: {
      "content-type":
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
    },
  });
}