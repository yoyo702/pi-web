"use client";
import { useMemo, useSyncExternalStore } from "react";
import { hubRequest } from "@/lib/hub-client";

const defaults = ["继续", "可以，按这个方案执行", "先暂停，等我确认", "总结当前进度和剩余任务"];
const key = "pi-web:quick-replies:v1";
const changed = "pi-web:quick-replies-changed";

function snapshot() {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function subscribe(refresh: () => void) {
  window.addEventListener("storage", refresh);
  window.addEventListener(changed, refresh);
  return () => {
    window.removeEventListener("storage", refresh);
    window.removeEventListener(changed, refresh);
  };
}

function useLocalReplies(): string[] {
  const raw = useSyncExternalStore(subscribe, snapshot, () => null);
  return useMemo(() => {
    if (raw !== null) {
      try {
        const items = JSON.parse(raw);
        if (Array.isArray(items) && items.every((item) => typeof item === "string")) return items;
      } catch {
        /* Keep the built-in choices accessible. */
      }
    }
    return defaults;
  }, [raw]);
}

type List = { revision: string; items: string[] | null; conflict?: boolean };
type State = { list?: List; failed?: boolean };
const initial: State = {};
let state = initial;
let sequence = 0;
const listeners = new Set<() => void>();
function publish(next: State) {
  state = next;
  for (const listener of listeners) listener();
}
async function refresh() {
  if (document.hidden) return;
  const request = ++sequence;
  try {
    const list = await hubRequest<List>("GET", "quick-replies");
    if (request === sequence) publish({ list });
  } catch {
    if (request === sequence) publish({ ...state, failed: true });
  }
}
function subscribeHub(fn: () => void) {
  listeners.add(fn);
  if (listeners.size === 1) {
    window.addEventListener("hub-quick-replies-changed", refresh);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    void refresh();
  }
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0) {
      window.removeEventListener("hub-quick-replies-changed", refresh);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", refresh);
      ++sequence;
      state = initial;
    }
  };
}
const ignore = () => () => {};
export function useReplyList(hub: boolean) {
  const local = useLocalReplies();
  const remote = useSyncExternalStore(
    hub ? subscribeHub : ignore,
    () => (hub ? state : initial),
    () => initial,
  );
  const replies = hub && !remote.list ? [] : remote.list?.items ?? local;
  async function persist(items: string[], base: string) {
    if (!hub) {
      localStorage.setItem(key, JSON.stringify(items));
      window.dispatchEvent(new Event(changed));
      return true;
    }
    const result = await hubRequest<List>("POST", "quick-replies", { base, items });
    ++sequence;
    publish({ list: result });
    return !result.conflict;
  }
  return {
    replies,
    persist,
    revision: remote.list?.revision ?? "",
    loading: hub && !remote.list,
    failed: remote.failed,
    refresh,
  };
}
export function useQuickReplies(hub: boolean) {
  return useReplyList(hub).replies;
}
