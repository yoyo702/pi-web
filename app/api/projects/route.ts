import { NextResponse } from "next/server";
import { changeProjectCatalog, getProjectCatalog } from "@/lib/project-catalog";
import { errorResponse } from "@/lib/http-error";

export const dynamic = "force-dynamic";
export async function GET() {
  try { return NextResponse.json(getProjectCatalog(), { headers: { "Cache-Control": "no-store" } }); }
  catch (error) { return errorResponse(error); }
}
export async function PATCH(req: Request) {
  try { return NextResponse.json(changeProjectCatalog((await req.json())?.changes)); }
  catch (error) { return errorResponse(error); }
}
