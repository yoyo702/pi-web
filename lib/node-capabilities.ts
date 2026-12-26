import { workspaceService, standalone } from "@/lib/workspace-scope";
// Each workspace is bound to one machine. Never assume the Hub's build is
// the node's API version. Old /api/home responses contain only "home".
export const NODE_CAPABILITIES = { visibleHeartbeat: true, sentHistory: true, sessionRevision: true, codexSync: true, claudeSync: true, btw: true, btwOptions: true };
type Capabilities = Partial<typeof NODE_CAPABILITIES> & { apiVersion?: number };

type Revision = { modified?: string; size?: number };
export function sameRevision(meta: Revision, loaded?: Revision | null) {
  return !!meta.modified && meta.modified === loaded?.modified &&
    (loaded.size === undefined || meta.size === undefined || meta.size === loaded.size);
}

export const nodeCapabilitiesFor = workspaceService(scope => {
  const { fetch } = scope;
  let cached: { until: number; result: Promise<Capabilities> } | undefined;

  function nodeCapabilities(): Promise<Capabilities> {
    if (cached && cached.until > Date.now()) return cached.result;
    const result = fetch("/api/home?capabilities=1", { cache: "no-store", signal: AbortSignal.timeout(5000) })
      .then(async response => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        const flags: Capabilities = {};
        for (const key of Object.keys(NODE_CAPABILITIES) as (keyof typeof NODE_CAPABILITIES)[]) {
          if (typeof data.capabilities?.[key] === "boolean") flags[key] = data.capabilities[key];
        }
        if (Number.isSafeInteger(data.apiVersion)) flags.apiVersion = data.apiVersion;
        if (typeof data.home === "string" && flags.btw === undefined) flags.btw = false;
        return flags;
      }).catch(() => {
        if (cached?.result === result) cached = undefined;
        return {};
      });
    cached = { until: Date.now() + 60_000, result };
    return result;
  }

  return { nodeCapabilities };
});

export const { nodeCapabilities } = nodeCapabilitiesFor(standalone);
