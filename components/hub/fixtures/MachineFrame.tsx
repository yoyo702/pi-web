import { useCallback, useEffect, useRef, useState } from "react";
import { MachinePage, machineProblem, type PageProps } from "../MachinePage";
import type { HubMachine } from "@/lib/hub-shell";
const LOAD_TIMEOUT_MS = 15_000;
/** From when a document has loaded until pi-web in it has reported. */
const START_TIMEOUT_MS = 5_000;

/** Browsers use the hub's own host name for every machine; only the port differs. */
export const machineOrigin = (machine: HubMachine) => `${location.protocol}//${location.hostname}:${machine.port}`;

interface Props extends PageProps {
  /** The page's frame, null when it is gone. Has to be stable: a change would look like another frame. */
  onFrame: (machineId: string, frame: HTMLIFrameElement | null) => void;
  /** A document has loaded in the frame, which may be the first one or not. */
  onLoad: (machineId: string) => void;
  onTimeout: (machineId: string) => void;
}
export function MachineFrame(props: Props) {
  const { machine, visible, page, onFrame, onLoad, onTimeout, onRetry } = props;
  const { id, name, connection } = machine;
  const [started, setStarted] = useState(false);
  const [attempt, setAttempt] = useState(0);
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

  return <MachinePage {...props}
    failureReason={`The page did not load within 15 seconds. Check that this browser can open ${machineOrigin(machine)}, then try again.`}
    onRetry={async () => { if (connection !== "offline") loadAgain(); await onRetry(id); }}>
    {started && <iframe inert={!!machineProblem(machine, page)} key={attempt} ref={frameRef} title={name}
      src={machineOrigin(machine) + "/"} allow="clipboard-read; clipboard-write; fullscreen; autoplay" onLoad={loaded} />}
  </MachinePage>;
}
