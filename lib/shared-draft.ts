import { chatStorageFor, retainWorkspace } from "@/lib/chat-storage";
import { draftStoreFor } from "@/lib/draft-store";
import { workspaceService } from "@/lib/workspace-scope";

type Snapshot = { revision: string; value: string };
export type DraftIssue = { remote?: Snapshot; message: string; resolve?: (mine: boolean) => void };
type Observer = { issue: (issue?: DraftIssue) => void; text: (value: string) => void };

// A single serialized writer per machine + key. An unmount requests a final
// flush, even if the previous version is still in flight.
export const sharedDraftsFor = workspaceService(scope => {
  const storage = chatStorageFor(scope);
  const drafts = draftStoreFor(scope);
  const machineId = scope.workspaceMachine();
  const queues = new Map<string, ReturnType<typeof create>>();
  function create(key: string) {
    const release = retainWorkspace(scope);
    const observers = new Set<Observer>();
    const stamp = "shared:" + key;
    // The server can commit even when the response is lost. On a later
    // read do not silently restore a draft that was sent in the meantime.
    const uploading = "uploading:" + key;
    function settled() {
      if (storage.readChatStorage(uploading)) storage.writeChatStorage(uploading, undefined);
    }
    let base = storage.readChatStorage<Snapshot>(stamp) ?? { revision: "", value: "" };
    const local = () => drafts.getDraft(key)?.value ?? "";
    let issue: DraftIssue | undefined;
    let busy = false, again = false, disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function report(value?: DraftIssue) {
      issue = value;
      observers.forEach(o => o.issue(value));
    }
    function accept(next: Snapshot, replace: boolean) {
      base = { revision: next.revision, value: next.value };
      storage.writeChatStorage(stamp, base);
      settled();
      if (replace && local() !== next.value) {
        drafts.setDraft(key, { value: next.value, images: drafts.getDraft(key)?.images ?? [] });
        observers.forEach(o => o.text(next.value));
      }
      report();
    }
    function disposeIfIdle() {
      if (disposed || observers.size || busy || drafts.isSending(key)) return;
      disposed = true;
      clearTimeout(timer);
      unsubscribe();
      queues.delete(key);
      release();
    }
    function schedule() {
      clearTimeout(timer);
      if (!observers.size) { void refresh(true); return; }
      timer = setTimeout(refresh, 650);
    }
    async function refresh(flush = false) {
      if (disposed) return;
      if (storage.isDeleted(stamp)) return disposeIfIdle();
      if (busy) { again = true; return; }
      if (issue?.remote || drafts.isSending(key) || (!flush && document.hidden)) return disposeIfIdle();
      const text = local();
      const dirty = text !== base.value;
      if (!observers.size && !dirty) return disposeIfIdle();
      const body = JSON.stringify({ key, machineId, ...(dirty ? { base: base.revision, value: text } : { known: base.revision }) });
      if (new Blob([body]).size > 65536) {
        report({ message: "Large draft · stored on this device only" });
        return disposeIfIdle();
      }
      busy = true;
      let succeeded = false;
      try {
        if (dirty) storage.writeChatStorage(uploading, true);
        const response = await scope.fetch("/api/hub/drafts", {
          method: "POST", headers: { "Content-Type": "application/json" }, body,
          signal: AbortSignal.timeout(8000), keepalive: dirty, redirect: "error",
        });
        const next = await response.json();
        if (storage.isDeleted(stamp)) return;
        if (!response.ok) {
          if (next?.code === "draft_quota") { report({ message: "Hub drafts full · stored on this device only" }); return; }
          throw new Error();
        }
        if (typeof next?.revision !== "string") throw new Error();
        if (next.unchanged && next.revision === base.revision) { settled(); report(); }
        else if (typeof next.value !== "string") throw new Error();
        else if (next.value === text) accept(next, false);
        else if (!dirty && !storage.readChatStorage(uploading) && local() === text && !drafts.getDraft(key)?.images.length && !drafts.isSending(key)) accept(next, true);
        else {
          report({ message: drafts.getDraft(key)?.images.length
            ? "Other draft differs · using it keeps this device’s attachments" : "Draft changed on another device",
            remote: next, resolve(mine) {
              if (disposed || issue?.remote !== next) return;
              accept(next, !mine);
              void refresh();
            } });
        }
        succeeded = true;
      } catch {
        report({ message: "Draft sync unavailable · retrying" });
      } finally {
        busy = false;
        const repeat = again || (succeeded && local() !== base.value);
        again = false;
        if (repeat && !issue?.remote && !drafts.isSending(key)) schedule();
        else disposeIfIdle();
      }
    }
    const unsubscribe = drafts.subscribe(key, () => {
      if (!drafts.isSending(key) && (local() !== base.value || !observers.size || busy)) schedule();
    });
    return {
      watch(observer: Observer) {
        observers.add(observer);
        observer.issue(issue);
        const resume = () => void refresh(document.hidden);
        const invalidate = () => { if (!document.hidden) schedule(); };
        const interval = setInterval(() => void refresh(), 120000);
        window.addEventListener("online", resume);
        window.addEventListener("hub-drafts-changed", invalidate);
        window.addEventListener("pagehide", resume);
        document.addEventListener("visibilitychange", resume);
        void refresh();
        return () => {
          observers.delete(observer);
          clearInterval(interval);
          window.removeEventListener("online", resume);
          window.removeEventListener("hub-drafts-changed", invalidate);
          window.removeEventListener("pagehide", resume);
          document.removeEventListener("visibilitychange", resume);
          if (!observers.size) { clearTimeout(timer); void refresh(true); }
        };
      },
    };
  }
  function watch(key: string, observer: Observer) {
    const status = storage.chatStorageSnapshot();
    if (!scope.sharedDrafts || !machineId || !status.ready || status.error) return;
    const queue = queues.get(key) ?? create(key);
    queues.set(key, queue);
    return queue.watch(observer);
  }
  return { watch };
});
