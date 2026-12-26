"use client";

import { useLayoutEffect, useState, type RefObject } from "react";
import { acquireWorkspace } from "@/lib/chat-storage";
import { hubEmbedFor } from "@/lib/hub-embed";
import { railCommandFor } from "@/lib/rail-command";
import { BOTTOM_BAR_MAX } from "@/lib/bottom-bar";
import type { HubState, HubMachine } from "@/lib/hub-shell";
import type { ToHub } from "@/lib/hub-protocol";
import type { PageStatus } from "@/components/hub/MachinePage";

export const barOf = ({ bar, machines }: HubState, machineId: string) => ({
  machineName: machines.find(machine => machine.id === machineId)?.name,
  barProjects: bar.filter(entry => entry.machineId === machineId).map(entry => entry.projectRoot),
  barFull: bar.length >= BOTTOM_BAR_MAX,
});

function bind(machine: HubMachine, sharedDrafts: boolean) {
  const { scope, release } = acquireWorkspace(machine.id, sharedDrafts);
  return { id: machine.id, machine, scope, release, client: { ...hubEmbedFor(scope), ...railCommandFor(scope) } };
}
export type Runtime = ReturnType<typeof bind>;

export function useHubWorkspace(id: string | null, runtime: RefObject<Runtime | null>,
  hub: RefObject<HubState | null>, receiver: RefObject<(machine: HubMachine, message: ToHub, state: HubState) => void>,
  told: RefObject<Map<string, { visible: boolean; bar: string }>>, setPage: (id: string, status: PageStatus | null) => void) {
  const [bound, setBound] = useState<Runtime | null>(null);
  useLayoutEffect(() => {
    const state = hub.current;
    const machine = state?.machines.find(node => node.id === id);
    if (!id || !state || !machine) return;
    const workspace = bind(machine, state.sharedDrafts === true);
    const bar = barOf(state, id);
    const connected = told.current;
    runtime.current = workspace;
    const disconnect = workspace.client.connectWorkspace(message => {
      if (runtime.current !== workspace) return;
      const latest = hub.current;
      const node = latest?.machines.find(candidate => candidate.id === id);
      if (node && latest) receiver.current(node, message, latest);
    }, bar);
    connected.set(id, { visible: true, bar: JSON.stringify(bar) });
    setBound(workspace);
    setPage(id, "ready");
    return () => {
      runtime.current = null;
      disconnect();
      connected.delete(id);
      setPage(id, null);
      setBound(null);
      workspace.release();
    };
  }, [id, runtime, hub, receiver, told, setPage]);
  return bound;
}
