import { createWorkspaceScope, workspaceService, standalone, type WorkspaceScope } from "@/lib/workspace-scope";

export const chatStorageFor = workspaceService(scope => {
  const { workspaceKey } = scope;
  /** Browser-local recovery for unsent messages, including image attachments. */
  const values = new Map<string, unknown>();

  const changed = new Set<string>();

  /** Keys whose last change is not in the database, with a number for that change. */
  const unwritten = new Map<string, number>();

  let changes = 0;

  const listeners = new Set<() => void>();

  let database: IDBDatabase | null = null;

  let opening: Promise<void> | null = null;

  let snapshot = { ready: false, error: "" };

  const publish = (next: typeof snapshot) => { snapshot = next; for (const listener of listeners) listener(); };

  const unavailable = () => publish({ ready: true, error: "Unsent messages could not be saved in this browser. Keep this page open to retain drafts and queued messages." });

  const chatStorageSnapshot = () => snapshot;

  const subscribeChatStorage = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

  function loadChatStorage(): Promise<void> {
    if (opening) return opening;
    opening = new Promise((resolve) => {
      if (typeof indexedDB === "undefined") { unavailable(); resolve(); return; }
      let finished = false;
      const finish = (error = false) => {
        if (finished) return;
        finished = true; clearTimeout(timer);
        if (error) {
          // A partial/failed read must never let mounting empty composers
          // overwrite records that have not been recovered yet.
          database?.close(); database = null;
          unavailable();
        } else publish({ ready: true, error: "" });
        resolve();
      };
      const timer = setTimeout(() => finish(true), 3_000);
      let request: IDBOpenDBRequest;
      try { request = indexedDB.open(workspaceKey("pi-web-unsent"), 1); } catch { finish(true); return; }
      request.onupgradeneeded = () => request.result.createObjectStore("messages");
      request.onerror = () => finish(true);
      request.onblocked = () => finish(true);
      request.onsuccess = () => {
        if (finished) { request.result.close(); return; }
        database = request.result;
        database.onversionchange = () => { database?.close(); database = null; unavailable(); };
        const transaction = database.transaction("messages", "readonly");
        const cursor = transaction.objectStore("messages").openCursor();
        cursor.onsuccess = () => {
          if (finished) return;
          const row = cursor.result;
          if (!row) return;
          if (typeof row.key === "string" && !changed.has(row.key)) values.set(row.key, row.value);
          row.continue();
        };
        transaction.oncomplete = () => { if (!finished) { for (const key of changed) persist(key); finish(); } };
        transaction.onerror = () => finish(true);
        transaction.onabort = () => finish(true);
      };
    });
    return opening;
  }

  function readChatStorage<T>(key: string): T | undefined { return values.get(key) as T | undefined; }

  const deletedKeys = new Set<string>();
  const isDeleted = (key: string) => deletedKeys.has(key);
  async function forgetUnsent(draft: string) {
    const keys = [draft, "side:" + draft].flatMap(id =>
      ["draft:", "queue:", "sending:", "shared:", "uploading:"].map(prefix => prefix + id));
    for (const key of keys) {
      deletedKeys.add(key);
      changed.add(key);
      values.delete(key);
      unwritten.delete(key);
    }
    await loadChatStorage();
    if (!database) throw Error("Cannot clear unsent messages");
    const tx = database.transaction("messages", "readwrite");
    const store = tx.objectStore("messages");
    for (const key of keys) store.delete(key);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  }

  function writeChatStorage(key: string, value: unknown) {
    if (isDeleted(key)) return;
    if (value === undefined) values.delete(key); else values.set(key, value);
    changed.add(key);
    unwritten.set(key, ++changes);
    return persist(key);
  }

  /** Whether a draft or queued message exists only in this page. */
  function hasUnwrittenChat(): boolean {
    return [...unwritten.keys()].some((key) => values.has(key));
  }

  function persist(key: string) {
    if (!database) return;
    const change = unwritten.get(key);
    try {
      const transaction = database.transaction("messages", "readwrite");
      const store = transaction.objectStore("messages");
      if (values.has(key)) store.put(values.get(key), key); else store.delete(key);
      return new Promise<void>(resolve => {
        transaction.oncomplete = () => { if (unwritten.get(key) === change) unwritten.delete(key); resolve(); };
        transaction.onerror = transaction.onabort = () => { unavailable(); resolve(); };
      });
    } catch { unavailable(); }
  }

  /** Release a discarded Hub workspace after its initial read and pending writes. */
  async function closeChatStorage() {
    await opening;
    database?.close();
    database = null;
  }

  return { forgetUnsent, isDeleted, chatStorageSnapshot, subscribeChatStorage, loadChatStorage, readChatStorage, writeChatStorage, hasUnwrittenChat, closeChatStorage };
});

export const { chatStorageSnapshot, subscribeChatStorage, loadChatStorage, readChatStorage, writeChatStorage, hasUnwrittenChat, closeChatStorage } = chatStorageFor(standalone);

// A rapid return to the same node must observe send completions from the old
// composer. Keep its scope only while a workspace, delivery or sync owns it.
const owners = new Map<string, { scope: WorkspaceScope; references: number }>();
export function acquireWorkspace(id: string, sharedDrafts: boolean) {
  const scope = owners.get(id)?.scope ?? createWorkspaceScope(id, sharedDrafts);
  return { scope, release: retainWorkspace(scope) };
}
export function retainWorkspace(scope: WorkspaceScope) {
  const id = scope.workspaceMachine();
  if (!id) return () => {};
  const owner = owners.get(id) ?? { scope, references: 0 };
  if (owner.scope !== scope) return () => {};
  owners.set(id, owner);
  owner.references++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    queueMicrotask(() => {
      if (--owner.references > 0) return;
      owners.delete(id);
      void chatStorageFor(scope).closeChatStorage();
    });
  };
}
