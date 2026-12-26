"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useCallback, useEffect, useState } from "react";
import { LogOut, Monitor, Network, Smartphone } from "lucide-react";
import { deviceLabel, hubLabel, lastActiveLabel } from "@/lib/device-label";
import { confirmAction } from "@/lib/confirm-action";

import { useHubEmbed } from "@/hooks/useHubEmbed";

interface Device {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  /** Absent for a hub. */
  userAgent?: string;
  name?: string;
  address: string;
  via: "password" | "pair" | "hub" | "unknown";
  current: boolean;
}

const VIA_LABEL: Record<Device["via"], string> = { password: "Signed in with password", pair: "Signed in with QR code", hub: "Connected hub", unknown: "Signed in" };

async function readJson<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || `Request failed (HTTP ${response.status})`);
  return data;
}

/** Settings → Devices: where this TianForge is signed in, with sign-out per device or everywhere else. */
export function SignedInDevices({ hub = false }: { hub?: boolean }) {
  const scope = useWorkspaceScope();
  const { workspaceMachine, nodeApi, fetch } = scope;

  const embedded = useHubEmbed().embedded && !hub;
  const machine = workspaceMachine();
  const devices = !hub && machine ? nodeApi(machine, "/api/auth/devices") : "/api/auth/devices";
  const [state, setState] = useState<{ loading: boolean; error: string; passwordRequired: boolean; devices: Device[] }>({ loading: true, error: "", passwordRequired: true, devices: [] });
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await readJson<{ passwordRequired: boolean; devices: Device[] }>(await fetch(devices, { cache: "no-store" }));
      setState({ loading: false, error: "", passwordRequired: data.passwordRequired, devices: data.devices });
    } catch (cause) {
      setState((current) => ({ ...current, loading: false, error: cause instanceof Error ? cause.message : String(cause) }));
    }
  }, [devices, fetch]);
  useEffect(() => { void load(); }, [load]);

  const signOut = async (device: Device) => {
    if (device.current && !await confirmAction("Sign out of this browser?")) return;
    setBusy(device.id);
    try {
      const data = await readJson<{ current: boolean }>(await fetch(devices + "/revoke", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: device.id }) }));
      if (data.current) { window.location.assign("/login"); return; }
      await load();
    } catch (cause) {
      // Refresh first: load() clears the error on success.
      await load();
      setState((current) => ({ ...current, error: cause instanceof Error ? cause.message : String(cause) }));
    } finally {
      setBusy(null);
    }
  };

  const signOutOthers = async () => {
    const hubNote = state.devices.some((device) => device.via === "hub" && !device.current) ? " Connected hubs are disconnected too and need a new link." : "";
    if (!await confirmAction(`Sign out every other device? They will need the password or a new QR code to sign in again.${hubNote}`)) return;
    setBusy("others");
    try {
      const data = await readJson<{ devices: Device[] }>(await fetch(devices + "/revoke-others", { method: "POST" }));
      setState((current) => ({ ...current, error: "", devices: data.devices }));
    } catch (cause) {
      // Devices may be signed out although a hub's removal could not be saved.
      await load();
      setState((current) => ({ ...current, error: cause instanceof Error ? cause.message : String(cause) }));
    } finally {
      setBusy(null);
    }
  };

  const others = state.devices.filter((device) => !device.current).length;
  const hubs = state.devices.filter((device) => device.via === "hub");
  const row = (device: Device) => {
    const hub = device.via === "hub";
    const userAgent = device.userAgent ?? "";
    const label = hub ? hubLabel(device.name) : deviceLabel(userAgent);
    const Icon = hub ? Network : /iPhone|iPad|Android|Mobile/.test(userAgent) ? Smartphone : Monitor;
    return <div key={device.id} className="settings-action-row settings-device-row" data-device-id={device.id}>
      <Icon size={16} aria-hidden="true" />
      <span>
        <strong>{label}{device.current && <em className="settings-device-current">This device</em>}</strong>
        <small title={userAgent || undefined}>{[lastActiveLabel(device.lastSeenAt), device.address, VIA_LABEL[device.via] ?? VIA_LABEL.unknown].filter(Boolean).join(" · ")}</small>
      </span>
      {/* The hub showing this page is removed in the hub. */}
      {!(embedded && device.current) && <button type="button" className="settings-device-signout" disabled={busy !== null} onClick={() => void signOut(device)} aria-label={hub ? `Disconnect ${device.name?.trim() || "hub"}` : `Sign out ${device.current ? "this device" : label}`}>{hub ? "Disconnect" : "Sign out"}</button>}
    </div>;
  };
  return <>
    <div className="settings-title"><h2>Signed-in devices</h2><p>Browsers and hubs that can open this TianForge. Sessions last 24 hours.</p></div>
    {state.loading && <p className="settings-hint" role="status">Loading devices…</p>}
    {state.error && <p className="settings-hint settings-error" role="alert">{state.error}</p>}
    {!state.loading && !state.passwordRequired && <p className="settings-hint">No password is set, so anyone who can reach this server can use it and there are no sign-ins to manage. Start the server with PI_WEB_PASSWORD to require one.</p>}
    {!state.loading && !state.passwordRequired && hubs.length > 0 && <section className="settings-section" aria-label="Signed-in devices">
      <h3>Hubs</h3>
      {hubs.map(row)}
    </section>}
    {!state.loading && state.passwordRequired && <>
      <section className="settings-section" aria-label="Signed-in devices">
        <h3>Devices</h3>
        {state.devices.map(row)}
        {state.devices.length === 0 && <p className="settings-hint">No devices are signed in.</p>}
      </section>
      <section className="settings-section">
        <h3>Everywhere else</h3>
        <button type="button" className="settings-action-row" disabled={busy !== null || others === 0} onClick={() => void signOutOthers()}>
          <LogOut size={16} />
          <span><strong>Sign out all other devices</strong><small>{others === 0 ? "Only this device is signed in" : `${others} other ${others === 1 ? "device" : "devices"}; this browser stays signed in`}</small></span>
          <span className="settings-value">Sign out</span>
        </button>
      </section>
    </>}
  </>;
}
