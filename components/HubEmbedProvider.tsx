"use client";

import { useLayoutEffect, type ReactNode } from "react";
import { startHubEmbed } from "@/lib/hub-embed";

/** Works with the hub at `hubOrigin` while this page is in one of its frames; null outside the hub. */
export function HubEmbedProvider({ hubOrigin, children }: { hubOrigin: string | null; children: ReactNode }) {
  // A layout effect, so that the page's own effects already see the hub's visibility.
  useLayoutEffect(() => hubOrigin ? startHubEmbed(hubOrigin, process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0") : undefined, [hubOrigin]);
  return children;
}
