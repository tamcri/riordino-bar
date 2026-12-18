import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { COOKIE_NAME, parseSessionValue } from "@/lib/auth";
import { resolvePvAccess, requirePvAccess } from "@/lib/pvAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);

export async function POST(req: Request) {
  const session = parseSessionValue(cookies().get(COOKIE_NAME)?.value ?? null);
  if (!session || session.role !== "admin") return NextResponse.json({ok:false,error:"Solo Admin"},{status:403});
  const body = await req.json().catch(() => null);
  const checkId = body?.check_id;
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (!uuid(checkId) || reason.length < 8 || reason.length > 1000) return NextResponse.json({ok:false,error:"ID o motivazione non valida (8-1000 caratteri)"},{status:400});
  try {
    const access = await resolvePvAccess(session);
    if (access.profile !== "standard") return NextResponse.json({ok:false,error:"FORBIDDEN"},{status:403});
    const { data: check, error } = await supabaseAdmin.from("stock_history_checks")
      .select("id,pv_id,inventory_header_id,upload_id,check_type,cancelled_at")
      .eq("id",checkId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!check || !check.upload_id || check.check_type === "recount" || check.cancelled_at) return NextResponse.json({ok:false,error:"Confronto non annullabile"},{status:409});
    await requirePvAccess(access,String(check.pv_id),"write");
    const { error: rpcError } = await supabaseAdmin.rpc("cancel_stock_history_compare",{
      p_check_id:checkId,p_username:session.username,p_reason:reason
    });
    if (rpcError) return NextResponse.json({ok:false,error:rpcError.message},{status:409});
    return NextResponse.json({ok:true});
  } catch(e:unknown) {
    const msg = e instanceof Error ? e.message : "Errore annullamento";
    return NextResponse.json({ok:false,error:msg},{status:msg === "FORBIDDEN" ? 403 : 500});
  }
}
