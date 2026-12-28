import { NextResponse } from "next/server";
import { botChats } from "@/lib/bot-chats";
import { errorResponse } from "@/lib/http-error";

export const dynamic = "force-dynamic";

/** GET ?id=&archived=1 → the chats of a Bot on every agent, or those put away, newest first. Starts no session. */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    return NextResponse.json({ chats: await botChats(searchParams.get("id") ?? "", searchParams.get("archived") === "1") }, { headers: { "Cache-Control": "no-store" } });
  }
  catch (error) { return errorResponse(error); }
}
