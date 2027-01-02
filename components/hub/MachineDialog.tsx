"use client";

import { MachineMark } from "@/components/ChatSync";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowDown, ArrowUp, X } from "lucide-react";
import { HubRequestError, hubRequest } from "@/lib/hub-client";
import type { HubMachine } from "@/lib/hub-shell";
import { SignedInDevices } from "@/components/SignedInDevices";
import { PairingCode } from "./PairingCode";
import { HubRelay } from "./HubRelay";
import { ScanMachine } from "./ScanMachine";
import { refreshMachineHealth } from "@/lib/machine-health";
import { MachineHealth } from "./MachineHealth";
import { HubOverlay } from "./HubOverlay";

export type MachineDialogView = { view: "add" | "manage" | "devices" } | { view: "link" | "certificate" | "health"; machineId: string };

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** What to say about a certificate that is not the one the hub knows. */
const interceptionWarning = (name: string) => `If nobody renewed the certificate of ${name}, somebody may be intercepting the connection.`;

/** False once the component is gone, as after a cancelled dialog: what its requests answer must not act on the page any more. */
function useIsMounted() {
  const isMounted = useRef(false);
  useEffect(() => {
    isMounted.current = true;
    return () => { isMounted.current = false; };
  }, []);
  return isMounted;
}

interface Certificates { saved: string | null; presented: string | null }

function Fingerprints({ saved, presented }: Certificates) {
  return <dl className="hub-fingerprints">
    <dt>Known to the hub</dt><dd><code>{saved ?? "None: it was from a known authority."}</code></dd>
    <dt>Shown by the machine now</dt><dd><code>{presented ?? "None: the machine uses plain HTTP."}</code></dd>
  </dl>;
}

/** `fingerprint`: the certificate the user agrees to. `saved` is given when it replaces another one. */
interface Question { text: string; fingerprint: string | null; saved?: string | null; confirm: string }

/** Connects a machine with a one-time link: a new one, or `machine` again. The hub may first ask for something; the link stays valid for the second attempt. */
export function MachineLinkForm({ machine, onDone, onCancel }: { machine?: HubMachine; onDone: (machine: HubMachine) => void; onCancel?: () => void }) {
  const [link, setLink] = useState("");
  const [pending, setPending] = useState("");
  const [name, setName] = useState("");
  const [confirmed, setConfirmed] = useState<{ acceptPlainHttp?: true; fingerprint?: string }>({});
  const [question, setQuestion] = useState<Question | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const isMounted = useIsMounted();

  /** What the hub asks for before it uses the link, or null when the request simply failed. */
  const questionFor = async ({ code, message, fingerprint }: HubRequestError): Promise<Question | null> => {
    if (code === "plain_http") return { text: message, fingerprint: null, confirm: "Connect without encryption" };
    if (!fingerprint) return null;
    if (code === "certificate_unverified") return { text: "The machine's certificate is not from a known authority. Compare its fingerprint with the one on the machine: if they differ, somebody may be intercepting the connection.", fingerprint, confirm: "Trust and connect" };
    if (code !== "certificate_changed" || !machine) return null;
    // If it cannot be had, that is the error: without the old one the user could not compare.
    const { saved } = await hubRequest<Certificates>("GET", `machines/${machine.id}/certificate`);
    return { text: `The machine shows another certificate than before. ${interceptionWarning(machine.name)}`, fingerprint, saved, confirm: "Trust and connect" };
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    // What the user has agreed to by pressing the button now.
    const agreed = question ? { ...confirmed, ...(question.fingerprint ? { fingerprint: question.fingerprint } : { acceptPlainHttp: true as const }) } : confirmed;
    setConfirmed(agreed);
    setQuestion(null);
    setError(null);
    setBusy(true);
    try {
      const fields = { link: link.trim(), ...(name.trim() && { name: name.trim() }), ...agreed };
      const deadline = Date.now() + 300_000;
      while (isMounted.current) {
        try {
          const answer = await hubRequest<{ machine: HubMachine }>(machine ? "PATCH" : "POST", machine ? `machines/${machine.id}` : "machines", fields);
          if (isMounted.current) onDone(answer.machine);
          break;
        } catch (cause) {
          if (!(cause instanceof HubRequestError) || cause.code !== "pairing_pending") throw cause;
          if (Date.now() >= deadline) throw new Error("Pairing expired. Scan a new code.");
          setPending(cause.message);
          await new Promise(resolve => setTimeout(resolve, 1500));
        }
      }
    } catch (cause) {
      try {
        const asked = cause instanceof HubRequestError ? await questionFor(cause) : null;
        if (asked) setQuestion(asked); else setError(errorText(cause));
      } catch (other) { setError(errorText(other)); }
    } finally { setBusy(false); setPending(""); }
  };
  const changeLink = (value: string) => {
    setLink(value);
    // They were about the other link's address.
    setConfirmed({});
    setQuestion(null);
    setError(null);
  };

  return <form className="hub-form" onSubmit={(event) => void submit(event)}>
    <h2>{machine ? `Connect ${machine.name} again` : "Add a machine"}</h2>
    <p>On the machine, open pi-web and go to Settings → Remote access → Connect to a hub. Paste the link it creates here within five minutes.</p>
    <ScanMachine disabled={busy} onLink={changeLink} />
    {pending && <div className="hub-pair" role="status"><strong aria-label="Verification code">{pending}</strong><p>Match this code on the machine and approve there.</p></div>}
    <label>Hub link<input autoFocus required value={link} disabled={busy} onChange={(event) => changeLink(event.target.value)} placeholder="https://machine:30141/hub-link#token=…" autoComplete="off" spellCheck={false} /></label>
    {!machine && <label>Name<input value={name} disabled={busy} maxLength={60} onChange={(event) => setName(event.target.value)} placeholder="Optional: the machine's own name otherwise" autoComplete="off" /></label>}
    {question && <div className="hub-question" role="alert"><p>{question.text}</p>{question.saved !== undefined ? <Fingerprints saved={question.saved} presented={question.fingerprint} /> : question.fingerprint && <code>{question.fingerprint}</code>}</div>}
    {error && <p className="hub-error" role="alert">{error}</p>}
    <div className="hub-card-actions">
      {onCancel && <button type="button" onClick={onCancel}>Cancel</button>}
      <button type="submit" className="is-primary" disabled={busy || !link.trim()}>{busy ? "Connecting…" : question?.confirm ?? "Connect"}</button>
    </div>
  </form>;
}

/** Both certificates of a machine that shows another one than the hub knows, and whether to accept the new one. */
function CertificateCheck({ machine: { id, name }, onDone, onCancel }: { machine: HubMachine; onDone: () => void; onCancel: () => void }) {
  const [certificate, setCertificate] = useState<Certificates | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const isMounted = useIsMounted();

  const load = useCallback(async () => {
    setBusy(true);
    try { setCertificate(await hubRequest("GET", `machines/${id}/certificate`)); setError(null); } catch (cause) { setError(errorText(cause)); } finally { setBusy(false); }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      await hubRequest("PATCH", `machines/${id}`, { fingerprint: certificate?.presented });
      if (isMounted.current) onDone();
    } catch (cause) {
      const { fingerprint = null } = cause instanceof HubRequestError ? cause : {};
      // It has changed once more since it was shown here.
      if (fingerprint) setCertificate((current) => ({ saved: current?.saved ?? null, presented: fingerprint }));
      setError(fingerprint ? "The machine shows yet another certificate now. Check it again." : errorText(cause));
      setBusy(false);
    }
  };
  return <div className="hub-form">
    <h2>Certificate of {name}</h2>
    <p>{interceptionWarning(name)} Accept the new certificate only if you expected it.</p>
    {certificate && <Fingerprints {...certificate} />}
    {error && <p className="hub-error" role="alert">{error}</p>}
    <div className="hub-card-actions">
      <button type="button" autoFocus onClick={onCancel}>Cancel</button>
      {certificate ? <button type="button" className="is-primary" disabled={busy || !certificate.presented} onClick={() => void accept()}>Accept new certificate</button>
        : <button type="button" disabled={busy} onClick={() => void load()}>{busy ? "Loading…" : "Try again"}</button>}
    </div>
  </div>;
}

const CONNECTION_LABEL = { online: "Online", connecting: "Connecting…", offline: "Offline" };

interface ManageProps {
  sharedDrafts?: boolean;
  unified?: boolean;
  live?: boolean;
  machines: HubMachine[];
  onView: (view: MachineDialogView) => void;
  onRetry: (machineId: string) => Promise<void>;
  onRemove: (machine: HubMachine) => Promise<void>;
  onClose: () => void;
}

function ManageMachines({ sharedDrafts, unified, live, machines, onView, onRetry, onRemove, onClose }: ManageProps) {
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  /** `id`: the machine whose buttons wait for it. */
  const run = async (id: string | null, action: () => Promise<unknown>) => {
    setError(null);
    setBusyId(id);
    try { await action(); } catch (cause) { setError(errorText(cause)); } finally { setBusyId(null); }
  };
  const rename = (machine: HubMachine, input: HTMLInputElement) => {
    const name = input.value.trim();
    if (!name || name === machine.name) { input.value = machine.name; return; }
    // The buttons stay usable: the click that ended the editing may be on one of them.
    void run(null, () => hubRequest("PATCH", `machines/${machine.id}`, { name }).catch((cause) => { input.value = machine.name; throw cause; }));
  };
  const move = (machine: HubMachine, target: HubMachine | undefined, position: "before" | "after") => {
    if (target) void run(machine.id, () => hubRequest("POST", "machines/order", { id: machine.id, targetId: target.id, position }));
  };
  return <div className="hub-form">
    <div className="hub-machine-row"><h2>Machines</h2>
      {unified && <button type="button" onClick={() => {
        machines.forEach(machine => refreshMachineHealth(machine.id));
        setRefresh(value => value + 1);
      }}>Check status</button>}
    </div>
    {unified && <small>Hub v{process.env.NEXT_PUBLIC_APP_VERSION} · {live ? machines.filter(m => m.connection === "online").length + " / " + machines.length + " online" : "Reconnecting · last known status"}</small>}
    <button type="button" className="hub-scan" onClick={() => onView({ view: "devices" })}>Hub devices & pairing</button>
    <ul className="hub-machines">
      {machines.map((machine, index) => {
        const { id, name, address, connection, code, reason } = machine;
        const busy = busyId === id;
        return <li key={id} aria-label={name}>
          <div className="hub-machine-row">
            <MachineMark id={id} name={name} />
            {/* Its own text while editing; a rename from elsewhere starts it over. */}
            <input key={name} defaultValue={name} maxLength={60} aria-label={`Name of ${name}`} onBlur={(event) => rename(machine, event.currentTarget)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Enter") event.currentTarget.blur();
              }} />
            <button type="button" aria-label={`Move ${name} up`} title="Move up" disabled={index === 0 || busy} onClick={() => move(machine, machines[index - 1], "before")}><ArrowUp size={13} /></button>
            <button type="button" aria-label={`Move ${name} down`} title="Move down" disabled={index === machines.length - 1 || busy} onClick={() => move(machine, machines[index + 1], "after")}><ArrowDown size={13} /></button>
          </div>
          <small title={address}>{CONNECTION_LABEL[connection]} · {address}</small>
          {unified && <MachineHealth sharedDrafts={sharedDrafts} machine={machine} live={!!live} refresh={refresh}/>}
          {!unified && machine.catalogSync && <small>Project sync · {machine.catalogSync.state}
            {machine.catalogSync.reason && ` (${machine.catalogSync.reason})`}
            {machine.catalogSync.lastSuccess && ` · Last successful sync ${new Date(machine.catalogSync.lastSuccess).toLocaleString("en-GB")}`}</small>}
          {reason && <small>{reason}</small>}
          <div className="hub-machine-row">
            <button type="button" disabled={busy} onClick={() => void run(id, () => onRetry(id))}>Try again</button>
            <button type="button" disabled={busy} onClick={() => onView({ view: "link", machineId: id })}>Connect again…</button>
            {(code === "certificate_changed" || code === "certificate_unverified") && <button type="button" disabled={busy} onClick={() => onView({ view: "certificate", machineId: id })}>Check certificate…</button>}
            <button type="button" className="is-danger" disabled={busy} onClick={() => void run(id, () => onRemove(machine))}>Remove…</button>
          </div>
        </li>;
      })}
    </ul>
    {error && <p className="hub-error" role="alert">{error}</p>}
    <div className="hub-card-actions">
      <button type="button" onClick={() => onView({ view: "add" })}>Add machine…</button>
      <button type="button" className="is-primary" onClick={onClose}>Done</button>
    </div>
  </div>;
}

/** Adding and managing machines. */
export function MachineDialog({ view, onConnected, ...props }: ManageProps & { view: MachineDialogView; onConnected: (machine: HubMachine) => void }) {
  const { machines, onClose } = props;
  const [refresh, setRefresh] = useState(0);
  const machine = "machineId" in view ? machines.find(({ id }) => id === view.machineId) : undefined;
  // Removed meanwhile, perhaps in another browser.
  const isGone = "machineId" in view && !machine;
  useEffect(() => { if (isGone) onClose(); }, [isGone, onClose]);
  if (isGone) return null;
  if (view.view === "health" && machine) return <HubOverlay label={machine.name + " connection"} onClose={onClose}>
    <div className="hub-form hub-connection">
      <div className="hub-machine-row"><h2>{machine.name}</h2>
        <button type="button" onClick={() => { refreshMachineHealth(machine.id); setRefresh(n => n + 1); }}>Check status</button>
        <button type="button" aria-label="Close" onClick={onClose}><X size={16} /></button>
      </div>
      <small>{props.live ? CONNECTION_LABEL[machine.connection] : "Hub disconnected"} · {machine.address}</small>
      <small>Round trip from this browser through the Hub to the agent and back.</small>
      <MachineHealth key={machine.id} machine={machine} sharedDrafts={props.sharedDrafts} live={!!props.live} refresh={refresh} />
      <div className="hub-card-actions">
        <button type="button" onClick={() => props.onView({ view: "manage" })}>Manage machines…</button>
        <button type="button" className="is-primary" onClick={onClose}>Done</button>
      </div>
    </div>
  </HubOverlay>;
  if (view.view === "devices") return <HubOverlay label="Hub devices" onClose={onClose}><HubDevices onClose={onClose} /></HubOverlay>;
  const label = view.view === "manage" ? "Machines" : view.view === "add" ? "Add a machine" : view.view === "link" ? `Connect ${machine!.name} again` : `Certificate of ${machine!.name}`;
  return <HubOverlay label={label} onClose={onClose}>
    {view.view === "manage" ? <ManageMachines {...props} />
      : view.view === "certificate" ? <CertificateCheck machine={machine!} onDone={onClose} onCancel={onClose} />
        : <MachineLinkForm machine={machine} onDone={onConnected} onCancel={onClose} />}
  </HubOverlay>;
}

function HubDevices({ onClose }: { onClose: () => void }) {
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  return <div className="hub-form">
    <h2>Hub devices</h2>
    <PairingCode onDone={refresh} />
    <HubRelay />
    <SignedInDevices hub key={revision} />
    <div className="hub-card-actions"><button type="button" onClick={onClose}>Done</button></div>
  </div>;
}
