"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { QRCodeSVG } from "@rc-component/qrcode";
import { Check, Copy, ExternalLink, RefreshCw, ShieldCheck, Wifi, X } from "lucide-react";
import { PairingCode } from "@/components/hub/PairingCode";
import { copyText } from "@/lib/clipboard";
import type { AccessAddress, AccessInfo } from "@/lib/access-links";
import { useHubEmbed } from "@/hooks/useHubEmbed";

interface PairingInfo {
  token: string;
  expiresAt: number;
}

const formatTime = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function MobileAccessDialog({ open = true, onClose, embedded = false }: { open?: boolean; onClose: () => void; embedded?: boolean }) {
  const scope = useWorkspaceScope();
  const { fetch } = scope;

  const { embedded: inHub } = useHubEmbed();
  const [info, setInfo] = useState<AccessInfo | null>(null);
  const [pairing, setPairing] = useState<PairingInfo | null>(null);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [hubLink, setHubLink] = useState<PairingInfo | null>(null);
  const [hubLinkBusy, setHubLinkBusy] = useState(false);
  const [hubLinkError, setHubLinkError] = useState<string | null>(null);
  const [hubOriginId, setHubOriginId] = useState("page");
  const [hubCopied, setHubCopied] = useState(false);
  /** The latest request for a hub link; a refresh drops it. */
  const hubLinkRequest = useRef(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setPairing(null);
    setPairingError(null);
    hubLinkRequest.current += 1;
    setHubLink(null);
    setHubLinkError(null);
    setHubLinkBusy(false);
    try {
      const response = await fetch("/api/access", { cache: "no-store" });
      const data = await response.json() as AccessInfo & { error?: string };
      if (!response.ok) throw new Error(data.error || "Unable to inspect network addresses");
      setInfo(data);
      setSelectedId((current) => {
        if (current && data.addresses.some((address) => address.id === current)) return current;
        return data.addresses.find((address) => address.reachable)?.id ?? data.addresses[0]?.id ?? null;
      });
      if (data.passwordRequired) {
        try {
          const pairingResponse = await fetch("/api/auth/pair", {
            method: "POST",
            credentials: "include",
            cache: "no-store",
          });
          const pairingData = await pairingResponse.json() as Partial<PairingInfo> & { error?: string };
          if (!pairingResponse.ok || typeof pairingData.token !== "string" || typeof pairingData.expiresAt !== "number") {
            throw new Error(pairingData.error || "Unable to create a mobile sign-in link");
          }
          setPairing({ token: pairingData.token, expiresAt: pairingData.expiresAt });
        } catch (cause) {
          setPairingError(cause instanceof Error ? cause.message : "Unable to create a mobile sign-in link");
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to inspect network addresses");
    } finally {
      setLoading(false);
    }
  }, [fetch]);

  useEffect(() => {
    if (!embedded && !open) return;
    void load();
  }, [embedded, load, open]);

  useEffect(() => {
    if (embedded || !open) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [embedded, onClose, open]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!pairing) return;
    const delay = Math.max(0, pairing.expiresAt - Date.now()) + 250;
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [pairing]);

  useEffect(() => {
    if (!hubCopied) return;
    const timer = window.setTimeout(() => setHubCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [hubCopied]);

  useEffect(() => {
    if (!hubLink) return;
    const delay = Math.max(0, hubLink.expiresAt - Date.now()) + 250;
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [hubLink]);

  useEffect(() => {
    // Background tabs (and a sleeping laptop) throttle or delay the setTimeout
    // above, so a dialog that gets foregrounded after the real expiry can still
    // show a dead QR code until the delayed timer eventually fires. Re-check
    // against the wall clock as soon as the page becomes visible again.
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") setNow(Date.now());
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  const selected = useMemo(
    () => info?.addresses.find((address) => address.id === selectedId) ?? null,
    [info, selectedId],
  );
  const pairingUrl = useMemo(() => {
    if (!selected || !pairing) return null;
    const url = new URL("/pair", selected.origin);
    url.searchParams.set("token", pairing.token);
    return url.toString();
  }, [pairing, selected]);
  const pairingExpired = pairing ? now >= pairing.expiresAt : false;
  // The address this page is open at always works for the person looking at it,
  // even behind Tailscale Serve or on loopback, where no interface address is listed.
  const hubOrigins = useMemo(() => {
    const pageOrigin = typeof window === "undefined" ? "" : window.location.origin;
    const options = pageOrigin ? [{ id: "page", label: "This address", origin: pageOrigin }] : [];
    for (const address of info?.addresses ?? []) {
      if (address.reachable && !options.some((option) => option.origin === address.origin)) options.push({ id: address.id, label: address.label, origin: address.origin });
    }
    return options;
  }, [info]);
  const hubOrigin = hubOrigins.find((option) => option.id === hubOriginId) ?? hubOrigins[0] ?? null;
  const hubOriginLoopback = hubOrigin ? ["localhost", "127.0.0.1", "[::1]"].includes(new URL(hubOrigin.origin).hostname) : false;
  // The token travels in the fragment, which a browser never sends to a server.
  const hubLinkUrl = useMemo(() => {
    if (!hubOrigin || !hubLink) return null;
    const url = new URL("/hub-link", hubOrigin.origin);
    url.hash = `token=${hubLink.token}`;
    return url.toString();
  }, [hubLink, hubOrigin]);
  const hubLinkExpired = hubLink ? now >= hubLink.expiresAt : false;
  const effectivePairingUrl = pairingUrl && !pairingExpired ? pairingUrl : null;

  if (!embedded && !open) return null;

  const copyUrl = async () => {
    if (!selected) return;
    await copyText(effectivePairingUrl ?? selected.origin);
    setCopied(true);
  };

  const createHubLink = async () => {
    const request = ++hubLinkRequest.current;
    const isLatest = () => request === hubLinkRequest.current;
    setHubLinkBusy(true);
    setHubLinkError(null);
    setHubLink(null);
    try {
      const response = await fetch("/api/hub-link/create", { method: "POST", credentials: "include", cache: "no-store" });
      const data = await response.json().catch(() => ({})) as Partial<PairingInfo> & { error?: string };
      if (!response.ok || typeof data.token !== "string" || typeof data.expiresAt !== "number") {
        throw new Error(data.error || "Unable to create a hub link");
      }
      if (!isLatest()) return;
      setHubLink({ token: data.token, expiresAt: data.expiresAt });
      setNow(Date.now());
    } catch (cause) {
      if (isLatest()) setHubLinkError(cause instanceof Error ? cause.message : "Unable to create a hub link");
    } finally {
      if (isLatest()) setHubLinkBusy(false);
    }
  };

  const copyHubLink = async () => {
    if (!hubLinkUrl) return;
    await copyText(hubLinkUrl);
    setHubCopied(true);
  };

  const content = (
      <section style={embedded ? embeddedDialogStyle : dialogStyle}>
        <header style={{ display: "flex", alignItems: "center", gap: 10, padding: "13px 14px", borderBottom: "1px solid var(--border)" }}>
          <Wifi size={16} color="var(--accent)" />
          <div style={{ minWidth: 0, flex: 1 }}>
            <h2 style={{ margin: 0, color: "var(--text)", fontSize: 14 }}>Remote access</h2>
            <p style={{ margin: "3px 0 0", color: "var(--text-dim)", fontSize: 10.5 }}>Choose an address and scan once to sign in on another device.</p>
          </div>
          <button type="button" onClick={() => void load()} disabled={loading} aria-label="Refresh addresses" title="Refresh addresses" style={iconButtonStyle}>
            <RefreshCw size={14} className={loading ? "animate-spin" : undefined} />
          </button>
          {!embedded && <button type="button" onClick={onClose} aria-label="Close remote access" title="Close" style={iconButtonStyle}>
            <X size={15} />
          </button>}
        </header>

        <div style={{ padding: 14, overflowY: "auto" }}>
          {error && <div role="alert" style={errorStyle}>{error}</div>}
          {!error && loading && !info && <div style={{ padding: 28, color: "var(--text-dim)", fontSize: 12, textAlign: "center" }}>Inspecting network addresses…</div>}
          {info && (
            <>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12 }}>
                <StatusPill text={info.protocol.toUpperCase()} positive={info.protocol === "https"} />
                <StatusPill text={info.passwordRequired ? "Password protected" : "No password"} positive={info.passwordRequired} />
                <span style={{ color: "var(--text-dim)", fontSize: 10, alignSelf: "center", marginLeft: 2 }}>listening on {info.listenHost}:{info.port}</span>
              </div>

              {info.addresses.length === 0 ? (
                <div style={warningStyle}>No usable LAN or Tailscale address was found. Connect this Mac to Wi-Fi/Ethernet or Tailscale, then refresh.</div>
              ) : (
                <div style={{ display: "grid", gap: 7 }}>
                  {info.addresses.map((address) => (
                    <AddressOption key={address.id} address={address} selected={address.id === selectedId} onSelect={() => setSelectedId(address.id)} />
                  ))}
                </div>
              )}

              {selected && (
                <>
                <h3 style={sectionHeadingStyle}>Sign in on a phone</h3>
                <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", alignItems: "center", gap: 18, marginTop: 8 }}>
                  <div style={{ padding: 10, borderRadius: 10, background: "#fff", lineHeight: 0, opacity: selected.reachable ? 1 : 0.62 }}>
                    <QRCodeSVG value={effectivePairingUrl ?? selected.origin} size={196} level="M" marginSize={2} title={effectivePairingUrl ? "Sign in to TianForge pi" : `Open ${selected.origin}`} />
                  </div>
                  <div style={{ flex: "1 1 220px", minWidth: 0, display: "grid", gap: 10 }}>
                    <div style={{ padding: "9px 10px", border: "1px solid var(--border)", borderRadius: 7, background: "var(--bg)", color: "var(--text)", font: "11px/1.45 var(--font-mono)", overflowWrap: "anywhere", userSelect: "text" }}>{selected.origin}</div>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button type="button" onClick={() => void copyUrl()} style={primaryButtonStyle}>{copied ? <Check size={13} /> : <Copy size={13} />}{copied ? "Copied" : effectivePairingUrl ? "Copy sign-in link" : "Copy link"}</button>
                      <button type="button" onClick={() => window.open(selected.origin, "_blank", "noopener,noreferrer")} style={secondaryButtonStyle}><ExternalLink size={13} />Open address</button>
                    </div>
                    <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 10.5, lineHeight: 1.5 }}>
                      {selected.kind === "tailscale" ? "The phone must be connected to the same Tailscale network." : "The phone must be on the same local network as this Mac."}
                    </p>
                  </div>
                </div>
                </>
              )}

              {selected && !selected.reachable && (
                <div style={warningStyle}>
                  This server is currently bound to <code>{info.listenHost}</code>, so other devices cannot connect yet. Stop it and run <code>npm run dev:https</code>, then reopen this dialog.
                </div>
              )}
              {selected?.reachable && !info.passwordRequired && (
                <div style={warningStyle}>Network access should be password protected. Restart with <code>PI_WEB_PASSWORD</code> configured before sharing this address.</div>
              )}
              {selected?.reachable && info.passwordRequired && (
                pairingUrl && pairingExpired
                  ? (
                    <div style={warningStyle}>
                      This sign-in link expired at {new Date(pairing!.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.
                      {" "}
                      <button type="button" onClick={() => void load()} disabled={loading} style={inlineRefreshButtonStyle}>
                        <RefreshCw size={13} />Expired — Refresh
                      </button>
                    </div>
                  )
                  : pairingUrl
                    ? <div style={safeStyle}><ShieldCheck size={14} />Scan to sign in automatically—no password entry. This link works once and expires at {new Date(pairing!.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.</div>
                    : <div style={warningStyle}>Automatic sign-in is unavailable{pairingError ? `: ${pairingError}` : ""}. Refresh after restarting the server, or enter the password on the phone.</div>
              )}
              {selected?.reachable && info.protocol === "https" && (
                <>
                  <p style={{ margin: "10px 2px 0", color: "var(--text-muted)", fontSize: 10.5, lineHeight: 1.5 }}>For a full-screen app without browser bars, use Share/Menu → Add to Home Screen on the phone, then open TianForge from its icon.</p>
                  <p style={{ margin: "7px 2px 0", color: "var(--text-dim)", fontSize: 10.5, lineHeight: 1.5 }}>If the phone reports a certificate error, install and trust the local mkcert CA on that phone.</p>
                </>
              )}

              {/* A hub cannot create links here. */}
              {hubOrigin && !inHub && (
                <div style={{ marginTop: 18, paddingTop: 12, borderTop: "1px solid var(--border)" }}>
                  <h3 style={{ ...sectionHeadingStyle, margin: 0 }}>Connect to a hub</h3>
                  <p style={{ margin: "4px 0 8px", color: "var(--text-dim)", fontSize: 10.5, lineHeight: 1.5 }}>
                    Paste a one-time link into a hub to add this machine to it. The hub gets full access to this machine until you remove it under Devices.
                  </p>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8, fontSize: 10.5, color: "var(--text-muted)" }}>
                    {hubOrigins.length > 1
                      ? <>
                        <label htmlFor="hub-link-address">Address</label>
                        <select id="hub-link-address" aria-label="Hub link address" value={hubOrigin.id} onChange={(event) => setHubOriginId(event.target.value)} style={{ minWidth: 0, maxWidth: "100%", padding: "4px 6px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg)", color: "var(--text)", font: "10.5px var(--font-mono)" }}>
                          {hubOrigins.map((option) => <option key={option.id} value={option.id}>{`${option.label} (${option.origin})`}</option>)}
                        </select>
                      </>
                      : <span style={{ font: "10.5px var(--font-mono)", overflowWrap: "anywhere" }}>{`${hubOrigin.label} (${hubOrigin.origin})`}</span>}
                  </div>
                  {hubOriginLoopback && <p style={{ margin: "0 0 8px", color: "var(--text-dim)", fontSize: 10.5, lineHeight: 1.5 }}>This address only works for a hub on this computer.</p>}
                  <PairingCode key={hubOrigin.origin} machineOrigin={hubOrigin.origin} />
                  {hubLinkError && <div role="alert" style={errorStyle}>{hubLinkError}</div>}
                  {hubLinkUrl && !hubLinkExpired ? (
                    <div style={{ display: "grid", gap: 8 }}>
                      <div style={{ padding: "8px 10px", border: "1px solid var(--border)", borderRadius: 7, background: "var(--bg)", color: "var(--text)", font: "10.5px/1.45 var(--font-mono)", overflowWrap: "anywhere", userSelect: "text" }}>{hubLinkUrl}</div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <button type="button" onClick={() => void copyHubLink()} style={secondaryButtonStyle}>{hubCopied ? <Check size={13} /> : <Copy size={13} />}{hubCopied ? "Copied" : "Copy hub link"}</button>
                        <span style={{ color: "var(--text-dim)", fontSize: 10.5 }}>Works once and expires at {formatTime(hubLink!.expiresAt)}.</span>
                      </div>
                    </div>
                  ) : (
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <button type="button" onClick={() => void createHubLink()} disabled={hubLinkBusy} style={secondaryButtonStyle}>
                        {hubLinkExpired ? "Create a new hub link" : "Connect to a hub"}
                      </button>
                      {hubLinkExpired && <span style={{ color: "var(--text-dim)", fontSize: 10.5 }}>The last link expired at {formatTime(hubLink!.expiresAt)}.</span>}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </section>
  );

  if (embedded) return <div aria-label="Remote access settings" style={embeddedOverlayStyle}>{content}</div>;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Remote access"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
      style={overlayStyle}
    >
      {content}
    </div>
  );
}

function AddressOption({ address, selected, onSelect }: { address: AccessAddress; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      style={{
        width: "100%", minHeight: 52, display: "flex", alignItems: "center", gap: 10,
        padding: "8px 10px", border: `1px solid ${selected ? "var(--accent)" : "var(--border)"}`,
        borderRadius: 8, background: selected ? "var(--bg-selected)" : "var(--bg)", color: "var(--text)",
        cursor: "pointer", textAlign: "left",
      }}
    >
      <span style={{ width: 9, height: 9, borderRadius: "50%", border: `2px solid ${selected ? "var(--accent)" : "var(--text-dim)"}`, background: selected ? "var(--accent)" : "transparent", boxShadow: selected ? "inset 0 0 0 2px var(--bg-panel)" : "none", flexShrink: 0 }} />
      <span style={{ minWidth: 0, flex: 1, display: "grid", gap: 3 }}>
        <strong style={{ fontSize: 11.5, fontWeight: 650 }}>{address.label}</strong>
        <span style={{ color: "var(--text-muted)", font: "10.5px/1.2 var(--font-mono)", overflowWrap: "anywhere" }}>{address.address}</span>
      </span>
      <span style={{ padding: "3px 6px", borderRadius: 999, background: address.reachable ? "color-mix(in srgb, #22c55e 14%, transparent)" : "var(--bg-hover)", color: address.reachable ? "#22c55e" : "var(--text-dim)", fontSize: 9.5, whiteSpace: "nowrap" }}>{address.reachable ? "Ready" : "Restart needed"}</span>
    </button>
  );
}

function StatusPill({ text, positive }: { text: string; positive: boolean }) {
  return <span style={{ padding: "3px 7px", borderRadius: 999, background: positive ? "color-mix(in srgb, var(--accent) 13%, transparent)" : "var(--bg-hover)", color: positive ? "var(--accent)" : "var(--text-muted)", fontSize: 9.5 }}>{text}</span>;
}

const sectionHeadingStyle: React.CSSProperties = { margin: "16px 0 0", color: "var(--text-muted)", fontSize: 11, fontWeight: 650 };
const overlayStyle: React.CSSProperties = { position: "fixed", inset: 0, zIndex: 1400, display: "grid", placeItems: "center", padding: 14, background: "rgba(0,0,0,.52)" };
const dialogStyle: React.CSSProperties = { width: "min(100%, 520px)", maxHeight: "min(760px, calc(100dvh - 28px))", display: "flex", flexDirection: "column", overflow: "hidden", border: "1px solid var(--border)", borderRadius: 11, background: "var(--bg-panel)", boxShadow: "0 22px 68px rgba(0,0,0,.48)" };
const embeddedOverlayStyle: React.CSSProperties = { width: "100%", height: "100%", minHeight: 0, overflow: "hidden", background: "var(--bg-panel)" };
const embeddedDialogStyle: React.CSSProperties = { width: "100%", height: "100%", minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden", background: "var(--bg-panel)" };
const iconButtonStyle: React.CSSProperties = { width: 28, height: 28, display: "grid", placeItems: "center", padding: 0, border: "1px solid var(--border)", borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: "pointer" };
const primaryButtonStyle: React.CSSProperties = { minHeight: 32, display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, padding: "0 11px", border: "1px solid var(--accent)", borderRadius: 6, background: "var(--accent)", color: "#fff", cursor: "pointer", font: "11px/1 inherit" };
const secondaryButtonStyle: React.CSSProperties = { ...primaryButtonStyle, borderColor: "var(--border)", background: "var(--bg-hover)", color: "var(--text)" };
const inlineRefreshButtonStyle: React.CSSProperties = { display: "inline-flex", alignItems: "center", gap: 4, padding: "2px 7px", border: "1px solid var(--border)", borderRadius: 5, background: "var(--bg-hover)", color: "var(--text)", cursor: "pointer", font: "10.5px/1 inherit" };
const warningStyle: React.CSSProperties = { marginTop: 12, padding: "9px 10px", border: "1px solid color-mix(in srgb, #f59e0b 35%, var(--border))", borderRadius: 7, background: "color-mix(in srgb, #f59e0b 8%, transparent)", color: "var(--text-muted)", fontSize: 10.5, lineHeight: 1.55 };
const safeStyle: React.CSSProperties = { marginTop: 12, display: "flex", alignItems: "center", gap: 7, padding: "8px 10px", borderRadius: 7, background: "color-mix(in srgb, #22c55e 8%, transparent)", color: "var(--text-muted)", fontSize: 10.5, lineHeight: 1.45 };
const errorStyle: React.CSSProperties = { padding: "10px 11px", border: "1px solid color-mix(in srgb, #ef4444 35%, var(--border))", borderRadius: 7, background: "color-mix(in srgb, #ef4444 8%, transparent)", color: "#f87171", fontSize: 11.5 };
