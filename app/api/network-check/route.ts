import { randomBytes } from "node:crypto";

export const dynamic = "force-dynamic";

// Fixed, incompressible payload. Never contact a user-supplied destination.
const sample = new Uint8Array(randomBytes(128 * 1024));

export function GET(request: Request) {
  const download = new URL(request.url).searchParams.get("download") === "1";
  return new Response(download ? sample : null, {
    status: download ? 200 : 204,
    headers: {
      "Cache-Control": "private, no-store, no-transform",
      "Content-Type": "application/octet-stream",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
}
