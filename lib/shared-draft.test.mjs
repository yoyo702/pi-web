import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { acquireWorkspace, chatStorageFor } = await jiti.import("./chat-storage.ts");
const { draftStoreFor } = await jiti.import("./draft-store.ts");
const { sharedDraftsFor } = await jiti.import("./shared-draft.ts");
const text = value => ({ value, images: [] });

async function fixture(t) {
  const db = new Map();
  let closed = false;
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  globalThis.window = new EventTarget();
  globalThis.indexedDB = { open() {
    const request = { result: {
      close() { closed = true; },
      transaction() {
        const tx = { objectStore: () => ({
          openCursor: () => {
            const cursor = { result: null };
            queueMicrotask(() => cursor.onsuccess());
            return cursor;
          },
          put(value, key) { db.set(key, value); },
          delete(key) { db.delete(key); },
        }) };
        setImmediate(() => tx.oncomplete?.());
        return tx;
      },
    } };
    queueMicrotask(() => request.onsuccess());
    return request;
  } };
  const { scope, release } = acquireWorkspace("test", true);
  await chatStorageFor(scope).loadChatStorage();
  const drafts = draftStoreFor(scope);
  const stops = [];
  const watch = (observer = {}) => {
    const stop = sharedDraftsFor(scope).watch("a", { issue() {}, text() {}, ...observer });
    stops.push(stop);
    return stop;
  };
  t.after(() => { stops.forEach(stop => stop()); release(); delete globalThis.indexedDB; delete globalThis.window; delete globalThis.document; });
  return { drafts, scope, release, db, closed: () => closed, watch };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test("a rejected prompt still restores after switching away and back while sending", async t => {
  const { scope, drafts, release, db, closed } = await fixture(t);
  const send = drafts.beginSend("a", text("rejected"));
  drafts.clearDraft("a");
  await send.committed;
  assert.equal(db.get("sending:a")[0].value, "rejected");
  release();
  await tick();
  assert.equal(closed(), false);
  const returning = acquireWorkspace("test", true);
  assert.equal(returning.scope, scope);
  drafts.setDraft("a", text("next"));
  send.finish(false);
  assert.equal(db.has("sending:a"), false);
  assert.equal(db.get("draft:a").value, "rejected\n\nnext");
  returning.release();
  await tick();
  assert.equal(closed(), true);
});

test("unmount during an upload serializes the later send tombstone against its acknowledgment", async t => {
  const { drafts, scope, watch, release, closed } = await fixture(t);
  const calls = [];
  let ack;
  scope.fetch = async (_, init) => {
    calls.push(JSON.parse(init.body));
    if (calls.length === 1) await new Promise(resolve => { ack = resolve; });
    return Response.json({ revision: String(calls.length), value: calls.at(-1).value });
  };
  drafts.setDraft("a", text("pending"));
  const stop = watch();
  const sent = drafts.beginSend("a", text("pending"));
  drafts.clearDraft("a");
  stop();
  release();
  sent.finish(true);
  assert.equal(calls.length, 1);
  ack();
  await tick();
  await tick();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { key: "a", machineId: "test", base: "1", value: "" });
  assert.equal(closed(), true);
});

test("a remote-only edit requires a decision if this device has an image", async t => {
  const { drafts, scope, watch } = await fixture(t);
  const image = { mimeType: "image/png", data: "image" };
  drafts.setDraft("a", { value: "", images: [image] });
  scope.fetch = async () => Response.json({ revision: "1", value: "other" });
  let conflict;
  const stop = watch({ issue(issue) { conflict = issue; } });
  await tick();
  assert.equal(drafts.getDraft("a").value, "");
  assert.equal(conflict.remote.value, "other");
  conflict.resolve(false);
  assert.deepEqual(drafts.getDraft("a"), { value: "other", images: [image] });
  await tick();
  stop();
});

test("a lost write response never silently restores the text after send", async t => {
  const { drafts, scope, watch } = await fixture(t);
  drafts.setDraft("a", text("sent"));
  scope.fetch = async () => { throw new Error("response lost"); };
  const stop = watch();
  await tick();
  const send = drafts.beginSend("a", text("sent"));
  drafts.clearDraft("a");
  send.finish(true);
  stop();
  await tick();
  scope.fetch = async () => Response.json({ revision: "accepted", value: "sent" });
  let issue;
  const close = watch({ issue(value) { issue = value; } });
  await tick();
  assert.equal(drafts.getDraft("a"), null);
  assert.equal(issue.remote.value, "sent");
  close();
});

test("what was written since the first message goes along when a new chat gets its id, and so does a refusal", async t => {
  const { drafts } = await fixture(t);
  const send = drafts.beginSend("new:/w", text("first"));
  drafts.clearDraft("new:/w");
  drafts.setDraft("new:/w", text("second"));
  const told = [];
  drafts.subscribe("id", restore => told.push(restore));
  drafts.moveDraft("new:/w", "id");
  assert.equal(drafts.getDraft("new:/w"), null);
  assert.equal(drafts.getDraft("id").value, "second");
  assert.equal(told.at(-1), true, "the box shows it");
  send.finish(false);
  assert.equal(drafts.getDraft("id").value, "first\n\nsecond");
  assert.equal(drafts.getDraft("new:/w"), null);
});
