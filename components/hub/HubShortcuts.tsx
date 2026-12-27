"use client";
import { useState } from "react";
import type { HubMachine, HubRecent } from "@/lib/hub-shell";
import type { HubRow } from "@/lib/hub-reader";
import { nodeApi } from "@/lib/workspace-scope";
import { confirmAction, promptAction } from "@/lib/confirm-action";

type Row = HubRow & HubRecent;
export function ChatShortcuts({ row, machine, done }: { row: Row; machine: string; done: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(action: "rename" | "archive" | "interrupt" | "copy") {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (action === "copy") {
        await navigator.clipboard.writeText([machine, row.title, row.cwd, row.snippet].filter(Boolean).join("\n"));
        done("Copied conversation details.");
        return;
      }
      const name = action === "rename" ? (await promptAction("Rename on " + machine, row.title))?.trim() : undefined;
      if (action === "rename" && !name) return;
      if (
        action !== "rename" &&
        !(await confirmAction(
          (action === "archive" ? "Archive this conversation" : "Stop the current turn") +
            " on " +
            machine +
            "?\n" +
            row.title,
        ))
      )
        return;
      const id = encodeURIComponent(row.id);
      const pi = row.kind === "pi";
      const stop = action === "interrupt";
      const path = pi
        ? (stop ? "/api/agent/" : "/api/sessions/") + id
        : "/api/" + row.kind + (stop ? "/chat/" : "/sessions/") + id + "/" + (stop ? "stop-turn" : action);
      const res = await fetch(nodeApi(row.machineId, path), {
        method: pi && !stop ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          stop ? { type: "abort_turn", stopToken: row.stopToken, cwd: row.cwd } : { cwd: row.cwd, name, archived: action === "archive" ? true : undefined },
        ),
        signal: AbortSignal.timeout(15000),
      });
      const result = await res.json().catch(() => null);
      if (!res.ok || result?.success === false) throw Error(result?.error || "Request failed");
      done(stop ? "Stop requested." : action === "archive" ? "Archived." : "Renamed.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Check the conversation before retrying.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button type="button" disabled={busy} onClick={() => void run("copy")}>
        Copy details
      </button>
      {row.kind !== "terminal" && (
        <>
          <button type="button" disabled={busy} onClick={() => void run("rename")}>
            Rename
          </button>
          {row.stopToken && (row.state === "working" || row.state === "approval") ? (
            <button type="button" disabled={busy} onClick={() => void run("interrupt")}>
              Stop turn
            </button>
          ) : row.state === "working" || row.state === "approval" ? null : (
            <button type="button" disabled={busy} onClick={() => void run("archive")}>
              Archive
            </button>
          )}
        </>
      )}
      {error && <small role="alert">{error}</small>}
    </>
  );
}

export function DailyReport({
  machines,
  history,
  tasks,
  open,
  partial,
}: {
  machines: HubMachine[];
  history: Row[];
  tasks: Row[];
  open: (r: Row) => void;
  partial: boolean;
}) {
  const today = new Date().toDateString();
  const [date, setDate] = useState(today);
  const [message, setMessage] = useState("");
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - i);
    return d.toDateString();
  });
  const rows = history
    .filter((r) => new Date(r.updatedAt).toDateString() === date)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const groups: [string, Row[]][] = [
    ["Waiting now", tasks.filter((r) => r.state === "approval")],
    ["Running now", tasks.filter((r) => r.state === "working")],
    ["Completed", rows.filter((r) => r.state === "completed")],
    ["Failed", rows.filter((r) => r.state === "failed")],
  ];
  const label = (r: Row) =>
    [machines.find((m) => m.id === r.machineId)?.name, r.cwd.split(/[\\/]/).at(-1), r.title].join(" · ");
  const warning = partial
    ? "Partial report · Check unavailable machines"
    : "Based on retained notifications · Up to 200 per machine";
  return (
    <section className="hub-daily">
      <select
        aria-label="Report date"
        value={date}
        onChange={(e) => {
          setDate(e.target.value);
          setMessage("");
        }}
      >
        {days.map((d) => (
          <option key={d}>{d}</option>
        ))}
      </select>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(
              [
                date,
                warning,
                ...groups.flatMap(([name, list]) => [name + " (" + list.length + ")", ...list.map((r) => "- " + label(r))]),
              ].join("\n"),
            );
            setMessage("Copied.");
          } catch {
            setMessage("Cannot access clipboard.");
          }
        }}
      >
        Copy report
      </button>
      <p role="status">{message || warning}</p>
      {groups.map(([name, list]) => (
        <section key={name}>
          <h3>
            {name} · {list.length}
          </h3>
          {list.map((row, i) => (
            <button type="button" key={row.machineId + (row.eventId ?? row.id) + i} onClick={() => open(row)}>
              {label(row)}
              <small>{row.snippet || new Date(row.updatedAt).toLocaleTimeString()}</small>
            </button>
          ))}
        </section>
      ))}
    </section>
  );
}
