import { reconcileProjectCatalog, type ProjectCatalog, type ProjectCatalogChange } from "./project-catalog-sync";
import type { ProjectWorkspace } from "./project-workspaces";

const PENDING_KEY = "pi-web:project-catalog-pending:v1";
const migratedKey = (id: string) => `pi-web:project-catalog-migrated:${id}`;
function isCatalog(value: unknown): value is ProjectCatalog {
  const item = value as ProjectCatalog | null;
  return !!item && typeof item.id === "string" && Number.isSafeInteger(item.revision) && item.revision >= 0 && Array.isArray(item.projects)
    && item.projects.every((project) => !!project && typeof project.projectRoot === "string" && typeof project.label === "string");
}
interface Options {
  fetch: typeof fetch;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  current: () => { workspaces: ProjectWorkspace[]; activeId: string | null };
  apply: (projects: ProjectWorkspace[]) => void;
  recover: () => Promise<ProjectWorkspace[]>;
  onError: (message: string | null) => void;
}

/** Serializes only this device's edits; pushed snapshots never turn into writes. */
export function createProjectCatalogClient(options: Options) {
  let catalog: ProjectCatalog | null = null;
  let pending: ProjectCatalogChange[] = [];
  let ready = false;
  let migrated = false;
  let stopped = false;
  let pendingOwner: string | null = null;
  let flushing: Promise<void> | null = null;
  let refreshing: Promise<void> | null = null;
  const readStorage = (key: string) => { try { return options.storage.getItem(key); } catch { return null; } };
  const writeStorage = (key: string, value: string) => { try { options.storage.setItem(key, value); } catch { /* live queue still works */ } };
  try {
    const saved = JSON.parse(readStorage(PENDING_KEY) || "null");
    if (saved && (saved.id === null || typeof saved.id === "string") && Array.isArray(saved.changes)) {
      // Validate cached operations before replaying; an unreadable cache cannot pin every future write.
      const validProject = (item: { projectRoot?: unknown; label?: unknown } | null) => !!item && typeof item.projectRoot === "string" && typeof item.label === "string";
      const valid = saved.changes.every((item: ProjectCatalogChange | null) => item && (
        item.type === "merge" ? Array.isArray(item.projects) && item.projects.every(validProject)
          : item.type === "remove" ? typeof item.projectRoot === "string"
            : (item.type === "add" || item.type === "rename") && validProject(item)));
      if (valid) { pending = saved.changes; pendingOwner = saved.id; }
    }
  } catch { /* malformed local cache must not prevent startup */ }
  const persist = () => writeStorage(PENDING_KEY, JSON.stringify({ id: pendingOwner, changes: pending }));
  const render = () => {
    if (!stopped && catalog && migrated) {
      const local = options.current();
      options.apply(reconcileProjectCatalog(local.workspaces, catalog, local.activeId, pending));
    }
  };
  const accept = (next: ProjectCatalog) => {
    if (catalog?.id === next.id && catalog.revision > next.revision) return;
    catalog = next;
  };
  const request = async (changes?: ProjectCatalogChange[]) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await options.fetch("/api/projects", {
        cache: "no-store", signal: controller.signal,
        ...(changes ? { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ changes }) } : {}),
      });
      if (!response.ok) throw new Error(`Project sync failed (HTTP ${response.status}). Changes are kept on this device.`);
      const value: unknown = await response.json();
      if (!isCatalog(value)) throw new Error("Invalid project catalog response");
      return value;
    } finally { clearTimeout(timer); }
  };
  const flush = (): Promise<void> => {
    if (stopped || !ready) return Promise.resolve();
    flushing ??= (async () => {
      try {
        while (pending.length && !stopped) {
          const batch = pending.slice(0, 500);
          const result = await request(batch);
          if (stopped) return;
          pending.splice(0, batch.length);
          accept(result);
          if (batch.some((change) => change.type === "merge")) {
            migrated = true;
            writeStorage(migratedKey(result.id), "true");
          }
          persist();
          render();
        }
        if (!stopped) options.onError(null);
      } catch (error) {
        if (!stopped) options.onError(error instanceof Error ? error.message : "Project sync failed. Changes are kept on this device.");
      }
    })().finally(() => { flushing = null; });
    return flushing;
  };
  const refresh = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    refreshing ??= (async () => {
      try {
        const next = await request();
        if (stopped) return;
        const switched = catalog !== null && catalog.id !== next.id;
        accept(next);
        const authoritative = catalog ?? next;
        if (!ready || switched) {
          ready = false;
          migrated = readStorage(migratedKey(next.id)) === "true";
          if (pendingOwner !== null && pendingOwner !== next.id) pending = [];
          pendingOwner = next.id;
          if (!migrated && !pending.some((change) => change.type === "merge")) {
            if (options.current().workspaces.length === 0 && authoritative.projects.length === 0 && authoritative.revision === 0) {
              const recovered = await options.recover();
              if (stopped) return;
              if (options.current().workspaces.length === 0) options.apply(recovered);
            }
            pending.unshift({ type: "merge", projects: options.current().workspaces.map(({ projectRoot, label }) => ({ projectRoot, label })) });
          }
          ready = true;
          persist();
        }
        render();
        await flush();
      } catch (error) {
        if (!stopped) options.onError(error instanceof Error ? error.message : "Project sync unavailable");
      }
    })().finally(() => { refreshing = null; });
    return refreshing;
  };
  return {
    refresh,
    enqueue(changes: ProjectCatalogChange[]) {
      if (stopped || changes.length === 0) return;
      pending.push(...changes);
      persist();
      void flush();
    },
    receive(value: unknown) {
      if (stopped || !isCatalog(value)) return;
      if (catalog && catalog.id !== value.id) { void refresh(); return; }
      accept(value);
      render();
      // A shared SSE reconnect also retries edits after a server restart,
      // even if the device never went offline or changed browser focus.
      if (!ready) void refresh();
      else if (pending.length) void flush();
    },
    reconcile: render,
    stop() { stopped = true; },
  };
}
