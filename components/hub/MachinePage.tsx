"use client";

import { useState } from "react";
import { X } from "lucide-react";
import type { HubMachine } from "@/lib/hub-shell";
import type { MachineDialogView } from "./MachineDialog";

/** `loading`: loaded or loading, but pi-web has not reported there yet. */
export type PageStatus = "loading" | "ready" | "failed" | "incompatible";

/** Why the machine's page cannot be used, or null. What the machine's status says explains more than a page that does not answer. */
export function machineProblem(machine: HubMachine, page: PageStatus | undefined): { code: string | null; reason: string } | null {
  if (machine.connection === "offline") return { code: machine.code, reason: [machine.reason ?? "The machine is offline.", machine.lastHeartbeat && "Last heartbeat " + new Date(machine.lastHeartbeat).toLocaleTimeString(), machine.incident && machine.incident.retries + " retries"].filter(Boolean).join(" · ") };
  if (page === "incompatible") return { code: "unsupported_version", reason: "The versions of pi-web on the machine and on this hub do not work together. Update both, then try again." };
  if (page === "failed") return { code: null, reason: "The workspace could not load. Reload this tab to try again." };
  return null;
}

export interface PageProps {
  children?: React.ReactNode;
  failureReason?: string;
  machine: HubMachine;
  visible: boolean;
  page: PageStatus | undefined;
  /** Asks the hub to connect to the machine again. */
  onRetry: (machineId: string) => Promise<void>;
  onOpenDialog: (view: MachineDialogView) => void;
  compact: boolean;
  onDismiss: () => void;
  onDetails: () => void;
  onSwitch: () => void;
  mobile: boolean;
}

export function MachinePage({ children, failureReason, machine, visible, page, onRetry, onOpenDialog, onSwitch, mobile, compact, onDismiss, onDetails }: PageProps) {
  const { id, name, connection } = machine;
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    try { await onRetry(id); } finally { setRetrying(false); }
  };
  const problem = machineProblem(machine, page);
  if (failureReason && page === "failed" && problem && connection !== "offline") problem.reason = failureReason;
  const fix = problem?.code === "grant_revoked" ? { label: "Connect again…", view: "link" as const }
    : problem?.code === "certificate_changed" || problem?.code === "certificate_unverified" ? { label: "Check certificate…", view: "certificate" as const } : null;
  return <div className="hub-page" style={visible ? undefined : { display: "none" }}>
    {!problem && page !== "ready" && <p className="hub-page-loading">Opening {name}…</p>}
    {children}
    {!problem && page !== "ready" && mobile && <button type="button" className="hub-page-late" onClick={onSwitch}>Switch project…</button>}
    {problem && compact && <div className={page === "ready" && problem.code !== "grant_revoked" ? "hub-disconnected" : "hub-disconnected is-empty"}>
      <div className="hub-card-actions">
        <span>{name} · {connection === "offline" ? "Offline" : "Unavailable"}</span>
        <button type="button" onClick={onDetails}>Details</button>
        <button type="button" data-hub-switch onClick={onSwitch}>Switch project…</button>
      </div>
    </div>}
    {problem && !compact && <div className="hub-page-cover">
      <section className="hub-card" role="alert">
        <div className="hub-problem-heading">
          <h1>{name}</h1>
          <button type="button" aria-label="Close" title="Close" onClick={onDismiss}><X size={18} /></button>
        </div>
        <p>{problem.reason}</p>
        <div className="hub-card-actions">
          <button type="button" data-hub-switch onClick={onSwitch}>Switch project…</button>
          <button type="button" disabled={retrying} onClick={() => void retry()}>{retrying ? "Trying…" : "Try again"}</button>
          {fix && <button type="button" className="is-primary" onClick={() => onOpenDialog({ view: fix.view, machineId: id })}>{fix.label}</button>}
        </div>
      </section>
    </div>}
  </div>;
}
