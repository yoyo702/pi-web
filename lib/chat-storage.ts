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
export const chatStorageSnapshot = () => snapshot;
export const subscribeChatStorage = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function loadChatStorage(): Promise<void> {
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
    try { request = indexedDB.open("pi-web-unsent", 1); } catch { finish(true); return; }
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

export function readChatStorage<T>(key: string): T | undefined { return values.get(key) as T | undefined; }
export function writeChatStorage(key: string, value: unknown): void {
  if (value === undefined) values.delete(key); else values.set(key, value);
  changed.add(key);
  unwritten.set(key, ++changes);
  persist(key);
}
/** Whether a draft or queued message exists only in this page. */
export function hasUnwrittenChat(): boolean {
  return [...unwritten.keys()].some((key) => values.has(key));
}
function persist(key: string): void {
  if (!database) return;
  const change = unwritten.get(key);
  try {
    const transaction = database.transaction("messages", "readwrite");
    const store = transaction.objectStore("messages");
    if (values.has(key)) store.put(values.get(key), key); else store.delete(key);
    transaction.oncomplete = () => { if (unwritten.get(key) === change) unwritten.delete(key); };
    transaction.onerror = unavailable;
    transaction.onabort = unavailable;
  } catch { unavailable(); }
}
