"use client";
import { useEffect, useRef } from "react";
import { createServerListStore } from "./server-list-store";
import type { ProjectGroup } from "@/lib/project-groups";
import { fetchJsonWithTimeout } from "@/lib/fetch-json";

const store = createServerListStore<ProjectGroup>("/api/project-groups", "groups");
let latestMutation = 0;
export async function changeProjectGroups(body: Record<string, unknown>) {
  const mutation = ++latestMutation;
  try {
    const { response, body: result } = await fetchJsonWithTimeout<{ groups: ProjectGroup[]; error?: string }>("/api/project-groups", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(result.error || "Could not save project groups");
    if (mutation === latestMutation) store.set(result.groups, store.begin());
    void store.refresh();
  } catch (error) { void store.refresh(); throw error; }
}
export function useProjectGroups(refreshKey?: number) {
  const groups = store.useItems();
  const previous = useRef(refreshKey);
  // Reuse the rail's existing refresh cadence rather than adding a timer.
  useEffect(() => {
    if (previous.current !== refreshKey) { previous.current = refreshKey; void store.refresh(); }
  }, [refreshKey]);
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === "visible") void store.refresh(); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);
  return groups;
}
