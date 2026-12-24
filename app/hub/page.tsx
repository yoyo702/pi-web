import { headers } from "next/headers";
import { notFound } from "next/navigation";

/** The hub's shell. Only the hub process (server/hub/hub-server.cjs) has it; in pi-web it is a 404. */
export default async function HubPage() {
  // Rendered per request: both processes serve the same build.
  await headers();
  if (!(globalThis as { __piWebHub?: boolean }).__piWebHub) notFound();
  return (
    <main style={{ flex: 1, display: "grid", placeItems: "center", padding: 20, color: "var(--text-muted)", fontSize: 13 }}>
      <p>The hub is running.</p>
    </main>
  );
}
