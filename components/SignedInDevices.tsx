"use client";

import { useCallback, useEffect, useState } from "react";
import { LogOut, Monitor, Smartphone } from "lucide-react";
import { deviceLabel, lastActiveLabel } from "@/lib/device-label";
import { confirmAction } from "@/lib/confirm-action";

interface Device {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  userAgent: string;
  address: string;
  via: "password" | "pair" | "unknown";
  current: boolean;
}

const VIA_LABEL: Record<Device["via"], string> = { password: "Signed in with password", pair: "Signed in with QR code", unknown: "Signed in" };

async function readJson<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || `Request failed (HTTP ${response.status})`);
  return data;
}

/** Settings → Devices: where this TianForge is signed in, with sign-out per device or everywhere else. */
export function SignedInDevices() {
  const [state, setState] = useState<{ loading: boolean; error: string; passwordRequired: boolean; devices: Device[] }>({ loading: true, error: "", passwordRequired: true, devices: [] });
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await readJson<{ passwordRequired: boolean; devices: Device[] }>(await fetch("/api/auth/devices", { cache: "no-store" }));
      setState({ loading: false, error: "", passwordRequired: data.passwordRequired, devices: data.devices });
    } catch (cause) {
      setState((current) => ({ ...current, loading: false, error: cause instanceof Error ? cause.message : String(cause) }));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const signOut = async (device: Device) => {
    if (device.current && !await confirmAction("Sign out of this browser?")) return;
    setBusy(device.id);
    try {
      const data = await readJson<{ current: boolean }>(await fetch("/api/auth/devices/revoke", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: device.id }) }));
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
    if (!await confirmAction("Sign out every other device? They will need the password or a new QR code to sign in again.")) return;
    setBusy("others");
    try {
      const data = await readJson<{ devices: Device[] }>(await fetch("/api/auth/devices/revoke-others", { method: "POST" }));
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
  return <>
    <div className="settings-title"><h2>Signed-in devices</h2><p>Browsers that can open this TianForge. Sessions last 24 hours.</p></div>
    {state.loading && <p className="settings-hint" role="status">Loading devices…</p>}
    {state.error && <p className="settings-hint settings-error" role="alert">{state.error}</p>}
    {!state.loading && !state.passwordRequired && <p className="settings-hint">No password is set, so anyone who can reach this server can use it and there are no sign-ins to manage. Start the server with PI_WEB_PASSWORD to require one.</p>}
    {!state.loading && state.passwordRequired && <>
      <section className="settings-section" aria-label="Signed-in devices">
        <h3>Devices</h3>
        {state.devices.map((device) => {
          const label = deviceLabel(device.userAgent);
          const Icon = /iPhone|iPad|Android|Mobile/.test(device.userAgent) ? Smartphone : Monitor;
          return <div key={device.id} className="settings-action-row settings-device-row" data-device-id={device.id}>
            <Icon size={16} aria-hidden="true" />
            <span>
              <strong>{label}{device.current && <em className="settings-device-current">This device</em>}</strong>
              <small title={device.userAgent}>{[lastActiveLabel(device.lastSeenAt), device.address, VIA_LABEL[device.via] ?? VIA_LABEL.unknown].filter(Boolean).join(" · ")}</small>
            </span>
            <button type="button" className="settings-device-signout" disabled={busy !== null} onClick={() => void signOut(device)} aria-label={`Sign out ${device.current ? "this device" : label}`}>Sign out</button>
          </div>;
        })}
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
