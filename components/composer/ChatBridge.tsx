"use client";

import { createContext } from "react";
import { workspaceService } from "@/lib/workspace-scope";

export const ChatTab = createContext("pi");
type Port = {
  draft: string;
  cwd: string;
  insert: (text: string) => void;
  show: (view: "files" | "side" | "review") => void;
  locate: (id: string, quiet?: boolean) => boolean;
};
export const chatPorts = workspaceService(() => {
  const ports = new Map<string, Port>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(fn => fn());
  return {
    get: (tab: string) => ports.get(tab),
    entries: () => ports.entries(),
    ready: (draft: string) => [...ports.values()].some(port => port.draft === draft),
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    register(tab: string, port: Port) {
      ports.set(tab, port);
      notify();
      return () => {
        if (ports.get(tab) === port) { ports.delete(tab); notify(); }
      };
    },
  };
});

export type Handoff = {
  /** `bot:<folder of its chats>` puts the draft into a new chat of that Bot. */
  target: "codex" | "claude" | "pi" | `bot:${string}`;
  cwd: string;
  text: string;
  from: string;
  draft: string;
  entry?: string;
};
export const Transfer = createContext<((request: Handoff) => string | null) | null>(null);
