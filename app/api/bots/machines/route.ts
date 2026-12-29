import { NextResponse } from "next/server";
import { botMachines } from "@/lib/bot-peers";

export const dynamic = "force-dynamic";

/** The other machines of the Hub and their projects, which a Bot of this one can be given. Empty without a Hub. */
export function GET() { return NextResponse.json({ machines: botMachines() }, { headers: { "Cache-Control": "no-store" } }); }
