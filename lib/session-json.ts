import { promisify } from "node:util";
import { gzip } from "node:zlib";

const compress = promisify(gzip);

// Session history can be large even after deferring media and thinking.
// The custom Next server doesn't compress these JSON responses by default.
export async function sessionJson(req: Request, data: unknown) {
  const json = JSON.stringify(data);
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "private, no-store",
    Vary: "Accept-Encoding",
  });
  const gzipAccepted = req.headers.get("accept-encoding")?.split(",").some(token => {
    const match = /^gzip(?:\s*;\s*q\s*=\s*([01](?:\.\d{0,3})?))?$/i.exec(token.trim());
    return match && Number(match[1] ?? 1) > 0 && Number(match[1] ?? 1) <= 1;
  });
  if (!gzipAccepted || json.length < 8192) return new Response(json, { headers });
  const bytes = await compress(json, { level: 4 });
  headers.set("Content-Encoding", "gzip");
  return new Response(bytes, { headers });
}
