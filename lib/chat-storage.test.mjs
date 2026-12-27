import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

/** A fresh copy of the module, as after a page load. `database` null: the browser refuses to open it. */
async function loadPage(database) {
  globalThis.indexedDB = { open: () => {
    const request = {};
    queueMicrotask(() => { if (database) { request.result = database; request.onsuccess(); } else request.onerror(); });
    return request;
  } };
  const jiti = createJiti(import.meta.url, { moduleCache: false, tsconfigPaths: true });
  const storage = await jiti.import("./chat-storage.ts");
  await storage.loadChatStorage();
  return storage;
}

/** Writes finish when the test calls `finish` on them, in any order. */
function fakeDatabase() {
  const writes = [];
  return {
    writes,
    transaction: (_name, mode) => {
      const transaction = { finish: () => transaction.oncomplete?.() };
      transaction.objectStore = () => ({ put() {}, delete() {}, openCursor: () => {
        const cursor = { result: null };
        queueMicrotask(() => { cursor.onsuccess(); transaction.oncomplete(); });
        return cursor;
      } });
      if (mode === "readwrite") writes.push(transaction);
      return transaction;
    },
  };
}

test("a chat counts as unwritten until its last change is in the database", async () => {
  const database = fakeDatabase();
  const { writeChatStorage, hasUnwrittenChat } = await loadPage(database);
  assert.equal(hasUnwrittenChat(), false);
  writeChatStorage("draft:a", { value: "h" });
  writeChatStorage("draft:a", { value: "hi" });
  assert.equal(hasUnwrittenChat(), true);
  database.writes[0].finish();
  assert.equal(hasUnwrittenChat(), true);
  database.writes[1].finish();
  assert.equal(hasUnwrittenChat(), false);
});

test("without a database only existing drafts count, not the failure itself", async () => {
  const { chatStorageSnapshot, writeChatStorage, hasUnwrittenChat } = await loadPage(null);
  assert.match(chatStorageSnapshot().error, /could not be saved/);
  assert.equal(hasUnwrittenChat(), false);
  writeChatStorage("draft:a", { value: "hi" });
  assert.equal(hasUnwrittenChat(), true);
  writeChatStorage("draft:a", undefined);
  assert.equal(hasUnwrittenChat(), false);
});

test("a temporary missing snapshot can recover, a confirmed deletion stays blocked", async () => {
  const jiti = createJiti(import.meta.url, {tsconfigPaths:true});
  const {sessionSnapshotCacheFor}=await jiti.import("./session-snapshot-cache.ts");
  const {createWorkspaceScope}=await jiti.import("./workspace-scope.ts");
  const cache=sessionSnapshotCacheFor(createWorkspaceScope("a"));
  const value={sessionId:"s",messages:[]};
  const prior=globalThis.indexedDB;
  delete globalThis.indexedDB;
  try {
    await cache.forgetSessionSnapshot("s",true);
    cache.saveSessionSnapshot(value,{persist:false});
    assert.equal(cache.getMemorySessionSnapshot("s"),null);
    cache.verifiedSession("s");
    cache.saveSessionSnapshot(value,{persist:false});
    assert.equal(cache.getMemorySessionSnapshot("s").sessionId,"s");
    await cache.forgetSessionSnapshot("s");
    cache.verifiedSession("s");
    cache.saveSessionSnapshot(value,{persist:false});
    assert.equal(cache.getMemorySessionSnapshot("s"),null);
  } finally {globalThis.indexedDB=prior;}
});
