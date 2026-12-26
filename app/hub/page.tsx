import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { HubShell } from "@/components/hub/HubShell";

/** The hub's shell. Only the hub process (server/hub/hub-server.cjs) has it; in pi-web it is a 404. */
export default async function HubPage() {
  // Rendered per request: both processes serve the same build.
  await headers();
  if (!(globalThis as { __piWebHub?: boolean }).__piWebHub) notFound();
  if (process.env.NODE_ENV === "development" && (globalThis as { __piHubGateway?: boolean }).__piHubGateway === false) {
    const { LegacyHub } = await import("@/components/hub/fixtures/LegacyHub");
    return <LegacyHub />;
  }
  return <HubShell />;
}
