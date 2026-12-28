"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { EMPTY_SHELL, HUB_PLACE_STORAGE_KEY, forgetPage, parsePlace, restorePlace, resumeChoice, syncMachines, type HubState, type ShellState } from "@/lib/hub-shell";
import { confirmAction } from "@/lib/confirm-action";
import type { Runtime } from "@/hooks/useHubWorkspace";

export function useHubNavigation(hub: HubState | null, unified: boolean, runtime: RefObject<Runtime | null>) {
  const [shell, setShell] = useState<ShellState>(EMPTY_SHELL);
  // Messages and answers arrive between renders and must build on the latest state.
  const shellRef = useRef(shell);
  const removing = useRef<string | null>(null);
  const machines = useRef<string[]>([]);
  useLayoutEffect(() => { machines.current = hub?.machines.map(({ id }) => id) ?? []; }, [hub]);
  const update = useCallback((next: ShellState, syncing = false) => {
    const previous = shellRef.current.current?.machineId;
    if (unified && previous && previous !== next.current?.machineId) {
      if (runtime.current?.id === previous && !(syncing && removing.current === previous) && runtime.current.client.hasUnsavedContent()) {
        // A remote removal cannot consent to destroying a local editor.
        if (!syncing) void confirmAction("Switch machines and discard unsaved edits?").then((ok) => {
          // Only from where it was asked.
          if (!ok || shellRef.current.current?.machineId !== previous) return;
          const choice = resumeChoice(shellRef.current, next, machines.current);
          if (!choice) return;
          shellRef.current = forgetPage(choice, previous);
          setShell(shellRef.current);
        });
        return;
      }
      // Only one workspace is mounted. A later visit must explicitly open
      // its selection even when this node was active earlier in the tab.
      next = forgetPage(next, previous);
    }
    shellRef.current = next;
    setShell(next);
  }, [runtime, unified]);
  // Which machine and project

  useLayoutEffect(() => {
    if (!hub) return;
    const ids = hub.machines.map(({ id }) => id);
    let next = shellRef.current;
    if (next === EMPTY_SHELL) {
      let place = null;
      try { place = parsePlace(localStorage.getItem(HUB_PLACE_STORAGE_KEY)); } catch { /* storage can be unavailable */ }
      if (place && ids.includes(place.machineId)) next = restorePlace(next, place);
    }
    next = syncMachines(next, ids);
    if (next !== shellRef.current) update(next, true);
  }, [hub, update]);

  const { current } = shell;
  const currentId = current?.machineId ?? null;
  const active = hub?.machines.find(({ id }) => id === currentId);
  const retained = !active && runtime.current?.id === currentId ? runtime.current.machine : undefined;
  const currentMachine = active ?? retained;
  useEffect(() => {
    if (!current) return;
    try { localStorage.setItem(HUB_PLACE_STORAGE_KEY, JSON.stringify(current)); } catch { /* storage can be unavailable */ }
  }, [current]);

  return { shell, shellRef, update, removing, currentId, currentMachine, retained };
}
