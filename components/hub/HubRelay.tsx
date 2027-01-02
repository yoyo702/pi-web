"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { formatMessage as fmt, type UiMessages } from "@/lib/ui-messages";
import { HubRequestError, hubRequest } from "@/lib/hub-client";
import { confirmAction } from "@/lib/confirm-action";
import { CopyTextButton } from "@/components/CopyTextButton";
import { QRCodeSVG } from "@rc-component/qrcode";

type RelayState = "connecting" | "ready" | "failed";
interface RelayEntry { relay: string; state: RelayState; reasonCode?: string | null; reason: string | null; url: string; certificateExpiresAt: number | null; domain: { accepted: boolean; reasonCode?: string | null; reason: string | null } | null }
interface RelayStatus {
  id: string | null; relays: RelayEntry[]; url: string | null; urls: string[];
  domain: { name: string; record: { name: string; type: string; value: string }; certificateExpiresAt: number | null; ready: boolean; reasonCode?: string | null; reason: string | null } | null;
}

type Labels = UiMessages["relay"];
function errorLabel(cause: unknown, fallback: keyof Labels): keyof Labels {
  switch (cause instanceof HubRequestError && cause.code) {
    case "relay_offline": return "offline";
    case "device_limit": return "deviceLimit";
    case "device_not_found": return "deviceMissing";
    case "invalid_request": return fallback;
    default: return "error";
  }
}

function reason(l: Labels, code?: string | null) {
  switch (code) {
    case "replaced": case "unauthorized": case "unreachable": case "certPending": case "certFailed":
    case "no_record": case "other_hub": case "dns_failed": case "unsupported": case "too_many": return l[code];
    case "invalid": case "relay_name": return l.invalidDomain;
    default: return l.error;
  }
}

function confirmRemoval(title: string, body: string, confirmLabel: string) {
  return confirmAction({title, body, confirmLabel, message: title+" "+body, destructive:true});
}

const REFRESH_MS = 3000;
const hostOf = (origin: string) => { try { return new URL(origin).host; } catch { return origin; } };

/**
 * Relays, so that this hub can be opened from anywhere, and a name of its own that leads to the nearest of them.
 * A relay's link holds its access key, which is sent once and never shown again.
 */
export function HubRelay() {
  const { messages:{relay:l},language } = useUiLanguage();
  const expires = (time:number) => fmt(l.expires,{date:new Date(time).toLocaleDateString(language)});
  const [status, setStatus] = useState<RelayStatus | null>(null);
  const [link, setLink] = useState("");
  const [domain, setDomain] = useState<string | null>(null);
  const [error, setError] = useState<keyof Labels | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => hubRequest<RelayStatus>("GET", "relay").then(setStatus, (cause: Error) => setError(errorLabel(cause,"error"))), []);
  useEffect(() => { void load(); }, [load]);
  // Poll more slowly once connected so a later outage also disables enrollment.
  const settling = !!status && (status.relays.some(entry => entry.state !== "ready" || !entry.certificateExpiresAt) || (!!status.domain && !status.domain.ready));
  useEffect(() => {
    if (!status?.relays.length) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") void load(); }, settling ? REFRESH_MS : 30000);
    return () => clearInterval(timer);
  }, [settling, load,status?.relays.length]);

  const run = async (method: "POST" | "DELETE", body: unknown, failed: keyof Labels = "error") => {
    setBusy(true); setError(null);
    try { setStatus(await hubRequest<RelayStatus>(method, "relay", body)); return true; }
    catch (cause) { setError(errorLabel(cause,failed)); return false; }
    finally { setBusy(false); }
  };
  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (await run("POST", { link: link.trim() }, "invalidLink")) setLink("");
  };
  const leave = async (entry: RelayEntry) => {
    if (!await confirmRemoval(fmt(l.leaveTitle,{host:hostOf(entry.relay)}),l.leaveBody,l.leave)) return;
    await run("DELETE", { relay: entry.relay });
  };
  const saveDomain = async (event: FormEvent) => {
    event.preventDefault();
    const name = (domain ?? "").trim();
    if (!name && status?.domain && !await confirmRemoval(fmt(l.removeDomain,{name:status.domain.name}),l.domainBody,l.remove)) return;
    if (await run("POST", { domain: name || null }, "invalidDomain")) setDomain(null);
  };

  const shownDomain = domain ?? status?.domain?.name ?? "";
  return <section className="hub-relay" aria-label={l.region}>
    <h3>{l.title}</h3>
    <small>{l.intro}</small>
    {error && <p role="alert">{l[error]}</p>}
    {status?.url && <div className="hub-relay-url">
      <code>{status.url}</code>
      <CopyTextButton text={status.url} label={l.copyAddress} />
    </div>}
    {!!status?.relays.length && <ul className="hub-relay-list">
      {status.relays.map(entry => <li key={entry.relay} aria-label={fmt(l.entry,{host:hostOf(entry.relay)})}>
        <div><b>{hostOf(entry.relay)}</b> <span role="status">{l[entry.state]}</span></div>
        {entry.reason && <small>{reason(l,entry.reasonCode)}</small>}
        {status.domain && entry.state === "ready" && <small>{status.domain.name} · {entry.domain?.accepted ? l.accepted : entry.domain?.reason ? reason(l,entry.domain.reasonCode) : l.pending}</small>}
        <small>{entry.url}{entry.certificateExpiresAt ? " · "+expires(entry.certificateExpiresAt) : ""}</small>
        <div className="hub-relay-actions">
          {entry.state === "failed" && <button type="button" disabled={busy} onClick={() => void run("POST", { retry: entry.relay })}>{l.retry}</button>}
          <button type="button" disabled={busy} onClick={() => void leave(entry)}>{l.leave}</button>
        </div>
      </li>)}
    </ul>}
    <form onSubmit={(event) => void add(event)}>
      <input aria-label={l.link} placeholder="https://relay.example.com#key=…" value={link} onChange={(event) => setLink(event.target.value)} autoComplete="off" spellCheck={false} />
      <button type="submit" disabled={busy || !link.trim()}>{status?.relays.length ? l.add : l.use}</button>
    </form>
    <small>{fmt(l.linkHint,{command:"tianforge-relay link"})}</small>

    {!!status?.relays.length && <div className="hub-relay-domain" role="group" aria-label={l.own}>
      <h3>{l.own}</h3>
      <small>{l.ownHint}</small>
      <form onSubmit={(event) => void saveDomain(event)}>
        <input aria-label={l.ownName} placeholder="hub.example.com" value={shownDomain} onChange={(event) => setDomain(event.target.value)} autoComplete="off" spellCheck={false} />
        <button type="submit" disabled={busy || shownDomain.trim() === (status.domain?.name ?? "")}>{shownDomain.trim() || !status.domain ? l.save : l.remove}</button>
      </form>
      {status.domain && <>
        <p role="status">{status.domain.ready && status.domain.certificateExpiresAt ? expires(status.domain.certificateExpiresAt) : status.domain.reason ? reason(l,status.domain.reasonCode) : l.waitingDomain}</p>
        <small>{l.dns}</small>
        <ul className="hub-relay-records">
          <li><code>{status.domain.record.name}</code> {status.domain.record.type} <code>{status.domain.record.value}</code> <CopyTextButton text={status.domain.record.value} label={l.copy} /></li>
          <li>{fmt(l.cname,{domain:status.domain.name})} CNAME {status.relays.map(entry => <code key={entry.relay}>{new URL(entry.relay).hostname}</code>)}</li>
        </ul>
      </>}
    </div>}

    <DeviceCertificates online={!!status?.url} />
  </section>;
}

interface DeviceCert { id: string; name: string; createdAt: number; expiresAt: number; installedAt: number | null; pendingUntil: number | null }
interface Added { device: DeviceCert; password: string; url: string | null; expiresAt: number }

/** Through the relay only devices with a certificate of this hub get anything; each is added here and installed once. */
function DeviceCertificates({online}:{online:boolean}) {
  const { messages:{relay:l}, language } = useUiLanguage();
  const date = (time:number) => new Date(time).toLocaleDateString(language);
  const [devices, setDevices] = useState<DeviceCert[] | null>(null);
  const [added, setAdded] = useState<Added | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<keyof Labels | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => hubRequest<{ devices: DeviceCert[] }>("GET", "device-certs").then(({ devices }) => setDevices(devices), (cause: Error) => setError(errorLabel(cause,"error"))), []);
  useEffect(() => { void load(); }, [load]);
  const installed = added && devices?.find(({ id }) => id === added.device.id)?.installedAt;
  // Only while a device is being installed: it shows up here once it connected with its certificate.
  useEffect(() => {
    if (!added || installed) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") void load(); }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [added, installed, load]);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!online || busy || !name.trim()) return;
    setBusy(true); setError(null);
    try { setAdded(await hubRequest<Added>("POST", "device-certs", { name: name.trim() })); setName(""); await load(); }
    catch (cause) { setError(errorLabel(cause,"error")); }
    finally { setBusy(false); }
  };
  const remove = async (device: DeviceCert) => {
    if (!await confirmRemoval(fmt(l.revoke,{name:device.name}),l.revokeBody,l.remove)) return;
    setBusy(true); setError(null);
    try { await hubRequest("DELETE", `device-certs/${device.id}`); if (added?.device.id === device.id) setAdded(null); await load(); }
    catch (cause) { setError(errorLabel(cause,"error")); }
    finally { setBusy(false); }
  };

  return <div className="hub-device-certs" aria-label={l.devices} role="group">
    <h3>{l.devices}</h3>
    <small>{l.devicesHint}</small>
    {!online && <p role="status">{l.offline}</p>}
    {error && <p role="alert">{l[error]}</p>}
    {added?.url && online && <div className="hub-device-cert-new">
      {installed ? <p role="status">{fmt(l.installed,{name:added.device.name,address:new URL(added.url).origin})}</p> : <>
        <p>{fmt(l.scan,{name:added.device.name})}</p>
        <strong aria-label={l.password}>{added.password}</strong>
        <QRCodeSVG value={added.url} size={184} marginSize={4} level="M" title={l.download} />
        <small>{fmt(l.linkExpires,{time:new Date(added.expiresAt).toLocaleTimeString(language)})}</small>
        <details>
          <summary>{l.instructions}</summary>
          <ul><li>{l.apple}</li><li>{l.android}</li><li>{l.computer}</li></ul>
        </details>
      </>}
      <button type="button" onClick={() => setAdded(null)}>{installed ? l.done : l.close}</button>
    </div>}
    {devices && devices.length > 0 && <ul className="hub-device-cert-list">
      {devices.map(device => <li key={device.id}>
        <span>{device.name}</span>
        <small>{device.installedAt ? fmt(l.installedAt,{date:date(device.installedAt)}) : device.pendingUntil ? l.waiting : l.notInstalled} · {fmt(l.expires,{date:date(device.expiresAt)})}</small>
        <button type="button" disabled={busy} onClick={() => void remove(device)}>{l.remove}</button>
      </li>)}
    </ul>}
    {devices?.length === 0 && !added && online && <small>{l.empty}</small>}
    <form onSubmit={(event) => void add(event)}>
      <input aria-label={l.deviceName} placeholder={l.deviceExample} disabled={!online || busy} maxLength={60} value={name} onChange={(event) => setName(event.target.value)} />
      <button type="submit" disabled={!online || busy || !name.trim()}>{l.addDevice}</button>
    </form>
  </div>;
}
