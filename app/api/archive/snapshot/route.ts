import { archiveLists } from "@/lib/pi-web-archive";
import { sessionJson } from "@/lib/session-json";
import { errorResponse } from "@/lib/http-error";

export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try {
    const start = performance.now();
    const response = await sessionJson(req, archiveLists());
    response.headers.set("Server-Timing", `pi;dur=${(performance.now() - start).toFixed(1)}`);
    return response;
  } catch (error) { return errorResponse(error); }
}
