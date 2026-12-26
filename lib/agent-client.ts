import { workspaceService, standalone } from "@/lib/workspace-scope";
// Client-side helper for POST /api/agent/[id].
//
// Every /api/agent/[id] route returns one of:
//   { success: true, data: <result> }
//   { error: string }              (non-2xx)
//
// Call sites previously repeated the same 5-line fetch block 13× in
// hooks/useAgentSession.ts. This helper collapses that down to one line.
import { reportMemoryRefusal } from "./server-memory";

export const agentClientFor = workspaceService(scope => {
  const { fetch } = scope;
  async function sendAgentCommand<T = unknown>(
    sessionId: string,
    command: Record<string, unknown>,
  ): Promise<T> {
    const res = await fetch(`/api/agent/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
    });
    const body = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      data?: T;
      error?: string;
      code?: string;
      memory?: unknown;
    };
    if (!res.ok || body.error) {
      reportMemoryRefusal(body);
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    if (command.type === "prompt" && body.success !== true) throw new SyntaxError("Missing send confirmation. Check the conversation before resending.");
    return body.data as T;
  }

  return { sendAgentCommand };
});

export const { sendAgentCommand } = agentClientFor(standalone);
