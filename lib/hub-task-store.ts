"use client";
import { readMachine } from "@/lib/hub-read-client";
import type { HubReadResult } from "@/lib/hub-reader";
import { pollHubTasks } from "@/lib/hub-task-poll";

type Listener = (value: HubReadResult | null) => void;
type Entry = {
  listeners: Set<Listener>;
  stop: () => void;
  value?: HubReadResult | null;
  refresh: () => void;
};

// One timer and one cancellable read per online machine. Drop the snapshot
// with its last subscriber, including on sign-out or removal from the Hub.
const entries = new Map<string, Entry>();
export function watchTasks(id: string, listener: Listener) {
  let entry = entries.get(id);
  if (!entry) {
    const listeners = new Set<Listener>();
    const current: Entry = { listeners, stop: () => {}, refresh: () => {} };
    entries.set(id, current);
    current.refresh = () => {
      current.stop();
      current.stop = pollHubTasks(async (signal) => {
        const next = await readMachine({ type: "tasks" }, AbortSignal.any([signal, AbortSignal.timeout(18000)]), id).catch(
          () => null,
        );
        if (signal.aborted) return;
        current.value = next;
        for (const notify of listeners) notify(next);
      });
    };
    current.refresh();
    entry = current;
  }
  entry.listeners.add(listener);
  if (entry.value !== undefined) listener(entry.value);
  return () => {
    entry.listeners.delete(listener);
    if (!entry.listeners.size && entries.get(id) === entry) {
      entry.stop();
      entries.delete(id);
    }
  };
}
export function refreshTasks(id: string) {
  entries.get(id)?.refresh();
}
