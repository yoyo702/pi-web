import { Suspense } from "react";
import { headers } from "next/headers";
import { AppShell } from "@/components/AppShell";
import { HubEmbedProvider } from "@/components/HubEmbedProvider";

/** The hub this page was requested through. Its proxy sets the header; without a hub session anyone could have. */
function hubOriginOf(requestHeaders: Headers): string | null {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const auth = require("@/server/auth.cjs") as { getHubFromRequest(req: { headers: Headers }): { grantId: string } | null };
  // The Hub serves / only on authenticated machine ports and replaces the origin header.
  if (!(globalThis as { __piWebHub?: boolean }).__piWebHub && !auth.getHubFromRequest({ headers: requestHeaders })) return null;
  const value = requestHeaders.get("x-pi-web-hub-origin") ?? "";
  try {
    const { origin, protocol } = new URL(value);
    return origin === value && /^https?:$/.test(protocol) ? origin : null;
  } catch {
    return null;
  }
}

export default async function Home() {
  const origin = hubOriginOf(await headers());
  return (
    <HubEmbedProvider hubOrigin={origin}>
      <Suspense>
        <AppShell />
      </Suspense>
    </HubEmbedProvider>
  );
}
