"use client";

import { subscribePageResume } from "@/lib/page-resume";
import { createContext, useContext, useEffect } from "react";
import type { CenterTab } from "@/lib/workspace/tabs";
import type { HubMachine } from "@/lib/hub-shell";

export const HubNotificationMachines = createContext<HubMachine[] | null>(null);
export const HubObscured = createContext(false);

export function useHubTitle(machines?: HubMachine[]) {
  const online = machines?.filter(machine => machine.connection === "online");
  const count = online?.reduce((total, machine) => total + (machine.unread ?? 0), 0) ?? 0;
  const waiting = online?.reduce((total, machine) => total + machine.approval, 0) ?? 0;
  const title = [count && "(" + count + " unread)", waiting && waiting + " waiting ·", "TianForge Hub"].filter(Boolean).join(" ");
  const enabled = !!machines;
  useEffect(() => {
    if (!enabled) return;
    const update = () => { if (document.title !== title) document.title = title; };
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [enabled, title]);
}

let focusedTarget: string | null = null;
export function focusedHubTarget() {
  return document.hidden || !document.hasFocus() ? null : focusedTarget;
}

// Send a short-lived lease only for the visible, focused chat. Separate leases
// keep a late blur from one tab from clearing a different tab's focus.
export function useHubPresence(machine: string | undefined, tab: CenterTab | undefined, pi: string | null) {
  const obscured = useContext(HubObscured);
  const id = tab?.kind === "pi" ? pi : tab?.kind === "terminal" ? tab.terminalId : tab?.sourceSessionId;
  const kind = tab?.kind.replace("-chat", "");
  const target = machine && id && !obscured ? JSON.stringify([machine, kind, id]) : null;
  useEffect(() => {
    if (!target) return;
    focusedTarget = target;
    return () => { if (focusedTarget === target) focusedTarget = null; };
  }, [target]);
  useEffect(() => {
    if (!target || !navigator.serviceWorker || typeof Notification === "undefined") return;
    const lease = crypto.randomUUID();
    let version = 0;
    let endpoint = "";
    let timer: number | undefined;
    const send = (value: string | null) => {
      void fetch("/api/push/view", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint, target: value, tab: lease }) }).catch(() => {});
    };
    const clear = () => {
      clearInterval(timer);
      if (endpoint) send(null);
      endpoint = "";
      version++;
    };
    const refresh = () => {
      clear();
      const current = version;
      if (document.hidden || !document.hasFocus() || Notification.permission !== "granted") return;
      void navigator.serviceWorker.getRegistration("/").then(worker => worker?.pushManager.getSubscription()).then(subscription => {
        if (version !== current || !subscription || document.hidden || !document.hasFocus()) return;
        endpoint = subscription.endpoint;
        send(target);
        timer = window.setInterval(() => send(target), 15000);
      }).catch(() => {});
    };
    const events = new AbortController();
    for (const name of ["pageshow", "focus", "online", "hub:subscription"]) window.addEventListener(name, refresh, events);
    for (const name of ["pagehide", "blur"]) window.addEventListener(name, clear, events);
    document.addEventListener("visibilitychange", refresh, events);
    refresh();
    return () => { events.abort(); clear(); };
  }, [target]);
}

// A short long-poll rechecks the authenticated session on every request.
export function useHubDelivery(enabled: boolean) {
  useEffect(() => {
    if (!enabled || !navigator.serviceWorker || typeof Notification === "undefined") return;
    let controller: AbortController | undefined;
    const stop = () => controller?.abort();
    async function start() {
      stop();
      if (Notification.permission !== "granted") return;
      controller = new AbortController();
      const { signal } = controller;
      while (!signal.aborted) {
        try {
          const worker = await navigator.serviceWorker.getRegistration("/");
          const sub = await worker?.pushManager.getSubscription();
          if (!sub || !worker?.active || signal.aborted) return;
          const response = await fetch("/api/push/live", { method: "POST", signal, headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ endpoint: sub.endpoint }) });
          if ([401, 403, 404, 204].includes(response.status)) return;
          if (response.ok) {
            const text = await response.text();
            if (text && !signal.aborted) worker.active?.postMessage({ type: "hub:deliver", payload: JSON.parse(text) });
            continue;
          }
        } catch { if (signal.aborted) return; }
        await new Promise(resolve => setTimeout(resolve, 5000));
      }
    }
    const events = new AbortController();
    window.addEventListener("pagehide", stop, events);
    window.addEventListener("hub:subscription", start, events);
    const resume = subscribePageResume(start, document, window, false);
    void start();
    return () => { resume(); events.abort(); stop(); };
  }, [enabled]);
}
