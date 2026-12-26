// A workspace owns a stable API client. Deferred callbacks always keep their
// original node, even after another workspace has mounted in the Hub.
export function nodeApi(id: string, path: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id) || !path.startsWith("/api/")) throw new Error("Invalid machine request");
  return "/api/hub/nodes/" + id + path;
}

const sharedLayout = new Set(["pi-web:project-rail-collapsed", "pi-sidebar-module", "pi-web:session-view", "pi-sidebar-sessions-h"]);

export function createWorkspaceScope(machine?: string, sharedDrafts = false) {
  function workspaceApi(path: string) {
    if (!machine || !path.startsWith("/api/") || path.startsWith("/api/hub/") ||
        /^\/api\/(?:auth\/(?:devices(?:\/[^?]*)?|session|logout|login)|client-error)(?:\?|$)/.test(path)) return path;
    return nodeApi(machine, path);
  }
  const fetch: typeof globalThis.fetch = (input, init) => {
    if (!machine) return globalThis.fetch(input, init);
    if (typeof input === "string" && input.startsWith("/")) return globalThis.fetch(workspaceApi(input), init);
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    const path = url.pathname + url.search;
    const routed = workspaceApi(path);
    if (url.origin !== location.origin || path === routed) return globalThis.fetch(input, init);
    return globalThis.fetch(input instanceof Request ? new Request(routed, input) : routed, init);
  };
  const workspaceKey = (key: string) => machine && !sharedLayout.has(key) ? "node:" + machine + ":" + key : key;
  function storage(type: "localStorage" | "sessionStorage") {
    return {
      getItem(key: string) { return globalThis[type].getItem(workspaceKey(key)); },
      setItem(key: string, value: string) { globalThis[type].setItem(workspaceKey(key), value); },
      removeItem(key: string) { globalThis[type].removeItem(workspaceKey(key)); },
    };
  }
  return { nodeApi, sharedDrafts, workspaceMachine: () => machine, workspaceApi, workspaceKey, fetch,
    workspaceStorage: storage("localStorage"), workspaceTabStorage: storage("sessionStorage") };
}

export type WorkspaceScope = ReturnType<typeof createWorkspaceScope>;
export const standalone = createWorkspaceScope();

/** Lazily instantiate each store once per workspace lifetime. */
export function workspaceService<T extends object>(create: (scope: WorkspaceScope) => T) {
  const instances = new WeakMap<WorkspaceScope, T>();
  return (scope: WorkspaceScope) => {
    let value = instances.get(scope);
    if (!value) { value = create(scope); instances.set(scope, value); }
    return value;
  };
}
