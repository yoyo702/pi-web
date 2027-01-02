import { createHubStatusStream, createHubStatusTracker } from "@/lib/hub-status";
import { createBoundedSseWriter, SSE_QUEUE_BYTES } from "@/lib/bounded-sse";
import { botInboxQuestions } from "@/lib/bot-agents";
import { connectHub, forgetHub } from "@/lib/bot-peers";
import { botView, listBots } from "@/lib/bot-store";
import { getProjectCatalog } from "@/lib/project-catalog";
import { archivedProjects } from "@/lib/pi-web-archive";
import { getRunningRpcSessionIds, subscribeRunningSessions } from "@/lib/rpc-manager";
import { listAllSessions } from "@/lib/session-reader";

export const dynamic = "force-dynamic";

type StatusMessage = { type: string; [key: string]: unknown };
type WorkspaceStatusBus = {
  subscribe(listener: (message: StatusMessage) => void): () => void;
  snapshot(kind: string): StatusMessage;
};
type HubTracker = ReturnType<typeof createHubStatusTracker>;

/** Only the error's name and code: a damaged file's parse error can quote its contents. */
const bounded = (error: unknown) => {
  if (!(error instanceof Error)) return "error";
  const code = (error as NodeJS.ErrnoException).code;
  return code ? `${error.name} ${code}` : error.name;
};

// One tracker for every connection: "recently completed" depends on what was
// seen running, which a reconnecting hub must not lose. It lives on `global`
// because route bundles can load separate copies of this module.
function sharedTracker(workspaceStatus: WorkspaceStatusBus, machine: () => { machineName: string; version: string }): HubTracker {
  const holder = globalThis as { __piWebHubStatusTracker?: HubTracker };
  const snapshot = (kind: string, field: string) => (workspaceStatus.snapshot(kind)[field] ?? []) as never;
  return holder.__piWebHubStatusTracker ??= createHubStatusTracker({
    terminals: () => snapshot("terminals", "terminals"),
    runningSessionIds: getRunningRpcSessionIds,
    codexRuntimes: () => snapshot("codex_runtimes", "runtimes"),
    claudeRuntimes: () => snapshot("claude_runtimes", "runtimes"),
    notifications: () => snapshot("notifications", "notifications"),
    listSessions: listAllSessions,
    catalogProjects: () => getProjectCatalog().projects,
    archivedRoots: () => new Set(archivedProjects().map((project) => project.path)),
    bots: () => listBots().map((bot) => ({ ...botView(bot), questions: botInboxQuestions(bot.id) })),
    machine: () => ({ name: machine().machineName, version: machine().version }),
    onError: (input, error) => console.error(`[hub-link] status input ${input} failed: ${bounded(error)}`),
  });
}

// GET /api/hub-link/status - SSE stream for a hub: one summary per project of
// this machine, sent when it changes. Needs a hub session, also without a password.
export async function GET(req: Request) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const auth = require("@/server/auth.cjs") as { getHubFromRequest(req: Request): { grantId: string } | null };
  const hub = auth.getHubFromRequest(req);
  if (!hub) {
    return Response.json({ error: "A hub session is required", code: "hub_session_required" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const workspaceStatus = require("@/server/workspace-status.cjs") as WorkspaceStatusBus;
  // Registers the notifications provider even before anything was recorded in this process.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("@/server/notifications.cjs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { machine } = require("@/server/hub-link-api.cjs") as { machine(): { machineName: string; version: string } };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const grants = require("@/server/hub-grants.cjs") as { listGrants(): { grantId: string }[] };
  const tracker = sharedTracker(workspaceStatus, machine);

  let cleanupStream: (() => void) | null = null;
  let writer: ReturnType<typeof createBoundedSseWriter> | null = null;
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let disconnect: (() => void) | undefined;
      let previous: string | undefined;
      function runtime() {
        const state = globalThis.__piRuntimeHost?.health();
        if (!state || state === previous || closed) return;
        previous = state;
        writer?.send({type:"pi_runtime", state}, "pi_runtime");
      }
      const monitor = setInterval(runtime, 4000);
      const hubStream = createHubStatusStream({
        tracker,
        bus: workspaceStatus,
        subscribeRunning: subscribeRunningSessions,
        send: (summary) => writer?.send(summary, "summary"),
        onError: (error) => console.error(`[hub-link] status summary failed: ${bounded(error)}`),
        stillAuthorized: () => auth.getHubFromRequest(req) !== null,
        onEnd: () => cleanup(),
        heartbeat: () => writer?.heartbeat(),
      });
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(monitor);
        hubStream.close();
        disconnect?.();
        try { if (!grants.listGrants().some(({ grantId }) => grantId === hub.grantId)) forgetHub(hub.grantId); } catch { /* It cannot be read now. */ }
        writer?.close();
        req.signal?.removeEventListener("abort", cleanup);
        try { controller.close(); } catch { /* already closed */ }
      };
      cleanupStream = cleanup;
      writer = createBoundedSseWriter(controller, cleanup, { type: "summary_refresh" });
      // Next sends the headers with the first chunk, and the first summary can take long.
      writer.heartbeat();
      runtime();
      req.signal?.addEventListener("abort", cleanup);
      if (req.signal?.aborted) cleanup();
      // Calls of Bots to other machines leave with the same stream.
      else disconnect = connectHub(hub.grantId, (frame) => writer?.send(frame));
    },
    pull() { writer?.flush(); },
    cancel() { cleanupStream?.(); },
  }, { highWaterMark: SSE_QUEUE_BYTES, size: (chunk: Uint8Array) => chunk.byteLength });

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-store", Connection: "keep-alive" },
  });
}
