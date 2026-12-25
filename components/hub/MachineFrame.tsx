"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { HubMachine } from "@/lib/hub-shell";
import type { MachineDialogView } from "./MachineDialog";

const LOAD_TIMEOUT_MS = 15_000;
/** From when a document has loaded until pi-web in it has reported. */
const START_TIMEOUT_MS = 5_000;

/** `loading`: loaded or loading, but pi-web has not reported there yet. */
export type PageStatus = "loading" | "ready" | "failed" | "incompatible";

/** Browsers use the hub's own host name for every machine; only the port differs. */
export const machineOrigin = (machine: HubMachine) => `${location.protocol}//${location.hostname}:${machine.port}`;

/** Why the machine's page cannot be used, or null. What the machine's status says explains more than a page that does not answer. */
export function machineProblem(machine: HubMachine, page: PageStatus | undefined): { code: string | null; reason: string } | null {
  if (machine.connection === "offline") return { code: machine.code, reason: machine.reason ?? "The machine is offline." };
  if (page === "incompatible") return { code: "unsupported_version", reason: "The versions of pi-web on the machine and on this hub do not work together. Update both, then try again." };
  if (page === "failed") return { code: null, reason: `The page did not load within 15 seconds. Check that this browser can open ${machineOrigin(machine)}, then try again.` };
  return null;
}

interface Props {
  machine: HubMachine;
  visible: boolean;
  page: PageStatus | undefined;
  /** The page's frame, null when it is gone. Has to be stable: a change would look like another frame. */
  onFrame: (machineId: string, frame: HTMLIFrameElement | null) => void;
  /** A document has loaded in the frame, which may be the first one or not. */
  onLoad: (machineId: string) => void;
  onTimeout: (machineId: string) => void;
  /** Asks the hub to connect to the machine again. */
  onRetry: (machineId: string) => Promise<void>;
  onOpenDialog: (view: MachineDialogView) => void;
  /** Opens the panel with the other projects, on phones: the button for that is in the page, which may not be there. */
  onSwitch: (() => void) | null;
}

/**
 * One machine's page. Its frame is only created while the machine is on screen
 * and not offline, and from then on left alone: hidden with `display: none`, and
 * loaded again only when there is no pi-web in it that could lose anything.
 */
export function MachineFrame({ machine, visible, page, onFrame, onLoad, onTimeout, onRetry, onOpenDialog, onSwitch }: Props) {
  const { id, name, connection } = machine;
  const [started, setStarted] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const wasOffline = useRef(false);
  /** Whether the current frame has loaded a document, be it an error page. */
  const hasLoaded = useRef(false);
  /** The machine came back while the frame was still loading. */
  const isDoubtful = useRef(false);
  const startTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pageRef = useRef(page);
  pageRef.current = page;
  const loadAgain = useCallback(() => {
    clearTimeout(startTimer.current);
    hasLoaded.current = isDoubtful.current = false;
    setAttempt((current) => current + 1);
  }, []);
  useEffect(() => () => clearTimeout(startTimer.current), []);
  const frameRef = useCallback((frame: HTMLIFrameElement | null) => onFrame(id, frame), [id, onFrame]);

  useEffect(() => { if (visible && connection !== "offline") setStarted(true); }, [connection, visible]);

  useEffect(() => {
    if (connection === "offline") wasOffline.current = true;
    if (connection !== "online" || !wasOffline.current) return;
    wasOffline.current = false;
    if (page !== "loading" && page !== "failed") return;
    // Its last document was an error page, or did not get as far as starting pi-web. One that is still
    // loading may arrive: starting over each time would keep a busy machine from ever sending it.
    if (hasLoaded.current) loadAgain(); else isDoubtful.current = true;
  }, [connection, loadAgain, page]);

  const loaded = () => {
    hasLoaded.current = true;
    onLoad(id);
    if (!isDoubtful.current) return;
    isDoubtful.current = false;
    startTimer.current = setTimeout(() => { if (pageRef.current === "loading" || pageRef.current === "failed") loadAgain(); }, START_TIMEOUT_MS);
  };

  useEffect(() => {
    if (page !== "loading" || !visible) return;
    const timer = setTimeout(() => onTimeout(id), LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [attempt, id, onTimeout, page, visible]);

  const retry = async () => {
    setRetrying(true);
    if (connection !== "offline") loadAgain();
    try { await onRetry(id); } finally { setRetrying(false); }
  };

  const problem = machineProblem(machine, page);
  const fix = problem?.code === "grant_revoked" ? { label: "Connect again…", view: "link" as const }
    : problem?.code === "certificate_changed" || problem?.code === "certificate_unverified" ? { label: "Check certificate…", view: "certificate" as const } : null;
  return <div className="hub-page" style={visible ? undefined : { display: "none" }}>
    {!problem && page !== "ready" && <p className="hub-page-loading">Opening {name}…</p>}
    {started && <iframe key={attempt} ref={frameRef} title={name} src={`${machineOrigin(machine)}/`} allow="clipboard-read; clipboard-write; fullscreen; autoplay" onLoad={loaded} />}
    {!problem && page !== "ready" && onSwitch && <button type="button" className="hub-page-late" onClick={onSwitch}>Switch project…</button>}
    {problem && <div className="hub-page-cover">
      <section className="hub-card" role="alert">
        <h1>{name}</h1>
        <p>{problem.reason}</p>
        <div className="hub-card-actions">
          {onSwitch && <button type="button" data-hub-switch onClick={onSwitch}>Switch project…</button>}
          <button type="button" disabled={retrying} onClick={() => void retry()}>{retrying ? "Trying…" : "Try again"}</button>
          {fix && <button type="button" className="is-primary" onClick={() => onOpenDialog({ view: fix.view, machineId: id })}>{fix.label}</button>}
        </div>
      </section>
    </div>}
  </div>;
}
