import type { MetadataRoute } from "next";
import { headers } from "next/headers";
import { getInstanceBranding } from "@/lib/instance-branding";

export default async function manifest(): Promise<MetadataRoute.Manifest> {
  await headers();
  const branding = getInstanceBranding();
  return {
    id: "/",
    name: branding.title,
    short_name: branding.shortName,
    description: "A browser workspace built on the pi coding agent",
    start_url: "/",
    scope: "/",
    display: "standalone",
    orientation: "any",
    background_color: "#1a1a1a",
    theme_color: "#1a1a1a",
    icons: [
      {
        src: `/instance-icon/192.png${branding.iconSuffix}`,
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: `/instance-icon/512.png${branding.iconSuffix}`,
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
    ],
  };
}
