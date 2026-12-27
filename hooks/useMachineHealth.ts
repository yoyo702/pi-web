"use client";

import { useCallback, useSyncExternalStore } from "react";
import { machineHealthSnapshot, subscribeMachineHealth } from "@/lib/machine-health";

export function useMachineHealth(id?: string) {
  const subscribe = useCallback((listener: () => void) =>
    id ? subscribeMachineHealth(id, listener) : () => {}, [id]);
  return useSyncExternalStore(subscribe, () => machineHealthSnapshot(id), () => machineHealthSnapshot());
}
