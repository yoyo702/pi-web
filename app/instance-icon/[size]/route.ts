import { readFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { getInstanceBadge } from "@/lib/instance-branding";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const BASE_ICONS: Record<string, string> = {
  "180.png": "apple-touch-icon.png",
  "192.png": "icon-192.png",
  "512.png": "icon-512.png",
};

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ size: string }> },
) {
  const { size } = await params;
  if (!Object.hasOwn(BASE_ICONS, size)) return new Response("Not found", { status: 404 });
  const baseName = BASE_ICONS[size];

  const base = await readFile(path.join(process.cwd(), "public", baseName));
  const badge = getInstanceBadge();
  if (!badge) return new Response(base, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=300" } });

  const pixels = Number.parseInt(size, 10);
  const radius = Math.round(pixels * 0.205);
  const center = pixels - radius - Math.round(pixels * 0.025);
  const fontSize = Math.round(pixels * (badge.length > 1 ? 0.2 : 0.25));
  const svg = `<svg width="${pixels}" height="${pixels}" xmlns="http://www.w3.org/2000/svg"><circle cx="${center}" cy="${center}" r="${radius}" fill="#7651d5" stroke="#fff" stroke-width="${Math.max(3, Math.round(pixels * 0.025))}"/><text x="${center}" y="${center}" dy=".35em" text-anchor="middle" font-family="sans-serif" font-size="${fontSize}" font-weight="800" fill="#fff">${badge}</text></svg>`;
  const image = await sharp(base).composite([{ input: Buffer.from(svg) }]).png().toBuffer();
  return new Response(new Uint8Array(image), { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=300" } });
}
