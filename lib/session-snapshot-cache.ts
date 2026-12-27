"use client";

import { workspaceService, standalone } from "@/lib/workspace-scope";
import type { AgentMessage, SessionContext, SessionTreeNode } from "./types";

export type CachedAgentPhase =
  | { kind: "waiting_model" }
  | { kind: "running_command" }
  | { kind: "running_tools"; tools: { id: string; name: string }[] }
  | null;

export interface SessionSnapshot {
  sessionId: string;
  updatedAt: number;
  data: {
    sessionId: string;
    filePath: string;
    tree: SessionTreeNode[];
    leafId: string | null;
    modified?: string;
    context: SessionContext;
  };
  messages: AgentMessage[];
  entryIds: string[];
  activeLeafId: string | null;
  streamState: {
    isStreaming: boolean;
    streamingMessage: Partial<AgentMessage> | null;
  };
  agentRunning: boolean;
  agentPhase: CachedAgentPhase;
}

const DB_NAME = "pi-web-session-cache";
const DB_VERSION = 1;
const STORE_NAME = "snapshots";

function cacheLimit(): number {
  if (typeof window === "undefined") return 3;
  return window.matchMedia("(max-width: 768px)").matches ? 3 : 5;
}

function cachedMessageLimit(): number {
  if (typeof window === "undefined") return 80;
  return window.matchMedia("(max-width: 768px)").matches ? 80 : 160;
}

function compactSnapshot(snapshot: SessionSnapshot): SessionSnapshot {
  const limit = cachedMessageLimit();
  if (snapshot.messages.length <= limit) return snapshot;
  const messages = snapshot.messages.slice(-limit);
  const idsAreAligned = snapshot.entryIds.length === snapshot.messages.length;
  const entryIds = idsAreAligned ? snapshot.entryIds.slice(-limit) : [];
  const previousPage = snapshot.data.context.page;
  return {
    ...snapshot,
    messages,
    entryIds,
    data: {
      ...snapshot.data,
      context: {
        ...snapshot.data.context,
        messages,
        entryIds,
        page: idsAreAligned ? {
          hasMore: true,
          beforeEntryId: entryIds[0] ?? null,
          totalMessages: Math.max(previousPage?.totalMessages ?? 0, snapshot.messages.length),
        } : {
          hasMore: false,
          beforeEntryId: null,
          totalMessages: Math.max(previousPage?.totalMessages ?? 0, snapshot.messages.length),
        },
      },
    },
  };
}

export const sessionSnapshotCacheFor = workspaceService(scope => {
  const { workspaceKey } = scope;
  const memorySnapshots = new Map<string, SessionSnapshot>();

  const forgotten = new Set<string>();
  const missing = new Set<string>();
  function verifiedSession(id: string) {
    missing.delete(id);
  }
  async function forgetSessionSnapshot(id:string, transient = false) {
    if (transient) missing.add(id);
    else forgotten.add(id);
    memorySnapshots.delete(id);
    const db=await openDatabase();
    if(!db){
      if(typeof indexedDB!=="undefined")throw Error("Session cache unavailable");
      return;
    }
    try {
      await new Promise<void>((resolve,reject)=>{
        const tx=db.transaction(STORE_NAME,"readwrite");
        tx.oncomplete=()=>resolve();
        tx.onabort=()=>reject(tx.error);
        tx.objectStore(STORE_NAME).delete(id);
      });
    }finally{db.close();}
  }

  function rememberInMemory(snapshot: SessionSnapshot): void {
    snapshot = compactSnapshot(snapshot);
    memorySnapshots.delete(snapshot.sessionId);
    memorySnapshots.set(snapshot.sessionId, snapshot);
    while (memorySnapshots.size > cacheLimit()) {
      const oldest = memorySnapshots.keys().next().value as string | undefined;
      if (!oldest) break;
      memorySnapshots.delete(oldest);
    }
  }

  function openDatabase(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === "undefined") return Promise.resolve(null);
    return new Promise((resolve) => {
      const request = indexedDB.open(workspaceKey(DB_NAME), DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "sessionId" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    });
  }

  function getMemorySessionSnapshot(sessionId: string): SessionSnapshot | null {
    const snapshot = memorySnapshots.get(sessionId) ?? null;
    if (!snapshot) return null;
    rememberInMemory(snapshot);
    return snapshot;
  }

  async function getPersistedSessionSnapshot(sessionId: string): Promise<SessionSnapshot | null> {
    if(forgotten.has(sessionId) || missing.has(sessionId))return null;
    const memory = getMemorySessionSnapshot(sessionId);
    if (memory) return memory;
    const db = await openDatabase();
    if (!db) return null;
    return new Promise((resolve) => {
      const transaction = db.transaction(STORE_NAME, "readonly");
      const request = transaction.objectStore(STORE_NAME).get(sessionId);
      request.onsuccess = () => {
        if(forgotten.has(sessionId) || missing.has(sessionId))return resolve(null);
        const snapshot = (request.result as SessionSnapshot | undefined) ?? null;
        if (snapshot) rememberInMemory(snapshot);
        resolve(snapshot);
      };
      request.onerror = () => resolve(null);
      transaction.oncomplete = () => db.close();
      transaction.onerror = () => db.close();
    });
  }

  async function persistSessionSnapshot(snapshot: SessionSnapshot): Promise<void> {
    const db = await openDatabase();
    if (!db) return;
    if (forgotten.has(snapshot.sessionId) || missing.has(snapshot.sessionId)) { db.close(); return; }
    await new Promise<void>((resolve) => {
      const transaction = db.transaction(STORE_NAME, "readwrite");
      const store = transaction.objectStore(STORE_NAME);
      store.put(snapshot);
      const all = store.getAll();
      all.onsuccess = () => {
        const snapshots = (all.result as SessionSnapshot[])
          .sort((a, b) => b.updatedAt - a.updatedAt);
        for (const stale of snapshots.slice(cacheLimit())) store.delete(stale.sessionId);
      };
      transaction.oncomplete = () => {
        db.close();
        resolve();
      };
      transaction.onerror = () => {
        db.close();
        resolve();
      };
    });
  }

  function saveSessionSnapshot(snapshot: SessionSnapshot, options: { persist?: boolean } = {}): void {
    if(forgotten.has(snapshot.sessionId) || missing.has(snapshot.sessionId))return;
    snapshot = compactSnapshot(snapshot);
    rememberInMemory(snapshot);
    if (options.persist !== false) void persistSessionSnapshot(snapshot).catch(() => {});
  }

  return { verifiedSession, forgetSessionSnapshot, getMemorySessionSnapshot, getPersistedSessionSnapshot, saveSessionSnapshot };
});

export const { getMemorySessionSnapshot, getPersistedSessionSnapshot, saveSessionSnapshot } = sessionSnapshotCacheFor(standalone);
