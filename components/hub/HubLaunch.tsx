"use client";

import { createContext, useEffect, useState, useSyncExternalStore } from "react";
import type { HubMachine, HubRecent } from "@/lib/hub-shell";
import { Workflow } from "./Workflow";
import { readMachine } from "@/lib/hub-read-client";
import type { HubRow } from "@/lib/hub-reader";
import {
  destinations,
  initialJob,
  getDraft,
  edit,
  subscribe,
  snapshot,
  clearResults,
  submitJobs,
  type Job,
} from "@/lib/hub-launch-service";
import { confirmAction, promptAction } from "@/lib/confirm-action";

export const OpenHubChat = createContext<((chat: HubRecent) => void) | null>(null);
export const HandoffNotice = createContext<((message: string, chat?: HubRecent) => void) | null>(null);
const templates = [
  {
    name: "Review changes",
    text: "Review pending changes for bugs and report findings with file references. Do not edit files.",
  },
  { name: "Test plan", text: "Identify the highest risk changes and propose a focused test plan. Do not edit files." },
  { name: "Progress summary", text: "Summarize recent commits, pending changes and remaining work. Do not edit files." },
];
const storage = "pi-web:hub:launch-templates";
function saved(): typeof templates {
  try {
    return JSON.parse(localStorage.getItem(storage) || "[]")
      .filter((t: { name: string; text: string }) => typeof t.name === "string" && typeof t.text === "string")
      .slice(0, 20);
  } catch {
    return [];
  }
}
function Outcome({ chat, open, row }: { chat: HubRecent; open: (chat: HubRecent) => void; row?: HubRow }) {
  const [text, set] = useState("");
  const [refresh, reload] = useState(0);
  const ended = row?.state === "completed" || row?.state === "failed";
  useEffect(() => {
    if (!ended && !refresh) return;
    const controller = new AbortController();
    void readMachine(
      { type: "preview", kind: chat.kind, id: chat.id, cwd: chat.cwd },
      AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
      chat.machineId,
    )
      .then((preview) => {
        const last = preview.messages?.filter((m) => m.role === "assistant").at(-1)?.text;
        if (!controller.signal.aborted) set(last?.slice(-1000) || "No response yet");
      })
      .catch(() => {
        if (!controller.signal.aborted) set("Preview unavailable");
      });
    return () => controller.abort();
  }, [chat, ended, refresh]);
  return (
    <>
      <button type="button" onClick={() => open(chat)}>
        Open · {chat.title}
      </button>
      <p>
        {row?.state ?? "Started · status unavailable"} · {new Date(chat.updatedAt).toLocaleTimeString()}
      </p>
      <p>{text || row?.snippet}</p>
      <button type="button" onClick={() => reload((n) => n + 1)}>
        Refresh response
      </button>
    </>
  );
}
export function HubLaunch({
  machines,
  open,
  initial,
  rows,
  project,
}: {
  machines: HubMachine[];
  open: (chat: HubRecent) => void;
  initial?: string;
  rows: (HubRecent & HubRow)[];
  project?: string;
}) {
  const choices = destinations(machines);
  const [empty] = useState(() => initialJob(machines, initial, project));
  const draft = useSyncExternalStore(subscribe, getDraft, getDraft);
  const jobs = draft.length ? draft : [empty];
  const [custom, setCustom] = useState(saved);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const receipts = useSyncExternalStore(subscribe, snapshot, snapshot);
  const busy = pending || receipts.some((r) => !r.chat && !r.error);
  const targets = jobs.map((j) => choices.find((c) => c.key === j.key));
  function store(next: typeof templates) {
    try {
      localStorage.setItem(storage, JSON.stringify(next));
      setCustom(next);
      setError("");
    } catch {
      setError("Could not save templates in this browser.");
    }
  }
  async function start(only?: number) {
    const selected = jobs.flatMap((job, i) => (only === undefined || only === i ? [{ job, i }] : []));
    if (selected.some(({ job, i }) => !targets[i] || !job.text.trim() || job.unconfirmed)) return;
    if (busy) return;
    setPending(true);
    try {
      const shared = new Set(selected.map(({ job }) => job.key)).size < selected.length;
      if (
        !(await confirmAction(
          "Start these tasks now?" +
            (shared ? " Tasks share a workspace. Concurrent edits can conflict." : "") +
            "\n" +
            selected
              .map(
                ({ job: j, i }) => targets[i]!.name + " · " + targets[i]!.cwd + " · " + j.kind + "\n" + j.text.slice(0, 180),
              )
              .join("\n\n"),
        ))
      )
        return;
      await submitJobs(jobs, targets, only);
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="hub-launch">
      <Workflow choices={choices} rows={rows} open={open}/>
      <small>Start up to four independent chats. Each task uses its selected project directly.</small>
      {!choices.length && <p>No online projects</p>}
      {jobs.map((job, i) => {
        const update = (change: Partial<Job>) => edit(jobs.map((j, n) => (i === n ? { ...j, ...change } : j)));
        return (
          <fieldset disabled={busy} key={i}>
            <legend>Task {i + 1}</legend>
            {!targets[i] && <small role="status">Destination unavailable. Choose an online project explicitly.</small>}
            {job.unconfirmed && !busy && (
              <div className="hub-launch-check">
                <p>Start unconfirmed. Check recent chats on the target machine before retrying.</p>
                <button type="button" onClick={() => update({ unconfirmed: false })}>I checked · Task did not start</button>
              </div>
            )}
            <select aria-label={"Destination " + (i + 1)} value={job.key} onChange={(e) => update({ key: e.target.value })}>
              {!targets[i] && <option value={job.key}>Select an online project</option>}
              {choices.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.name}
                </option>
              ))}
            </select>
            <select
              aria-label={"Agent " + (i + 1)}
              value={job.kind}
              onChange={(e) => update({ kind: e.target.value as Job["kind"] })}
            >
              <option value="codex">Codex</option>
              <option value="claude">Claude</option>
            </select>
            <select aria-label={"Template " + (i + 1)} value="" onChange={(e) => update({ text: e.target.value })}>
              <option value="" disabled>
                Use template…
              </option>
              {[...custom, ...templates].map((t, n) => (
                <option key={n} value={t.text}>
                  {t.name}
                </option>
              ))}
            </select>
            <textarea
              aria-label={"Instructions " + (i + 1)}
              rows={3}
              maxLength={16000}
              placeholder="Task instructions"
              value={job.text}
              onChange={(e) => update({ text: e.target.value })}
            />
            <button
              type="button"
              disabled={!job.text.trim()}
              onClick={async () => {
                const name = (await promptAction("Save template in this browser", ""))?.trim().slice(0, 64);
                if (name) store([{ name, text: job.text }, ...custom.filter((t) => t.name !== name)].slice(0, 20));
              }}
            >
              Save template
            </button>
            {jobs.length > 1 && (
              <button type="button" onClick={() => edit(jobs.filter((j) => j !== job))}>
                Remove task
              </button>
            )}
            {jobs.length > 1 && (
              <button
                type="button"
                disabled={!targets[i] || !job.text.trim() || !!job.unconfirmed}
                onClick={() => void start(i)}
              >
                Start only task {i + 1}
              </button>
            )}
          </fieldset>
        );
      })}
      {custom.length > 0 && (
        <details>
          <summary>Manage saved templates</summary>
          {custom.map((t) => (
            <button type="button" key={t.name} onClick={() => store(custom.filter((x) => t !== x))}>
              Delete · {t.name}
            </button>
          ))}
        </details>
      )}
      {error && <p role="alert">{error}</p>}
      <button
        type="button"
        disabled={busy || jobs.length >= 4}
        onClick={() =>
          edit([...jobs, { ...empty, key: choices.find((c) => !jobs.some((j) => j.key === c.key))?.key ?? empty.key }])
        }
      >
        + Add task
      </button>
      <button
        type="button"
        disabled={busy || jobs.some((j, i) => !targets[i] || !j.text.trim() || !!j.unconfirmed)}
        onClick={() => void start()}
      >
        Review and start
      </button>
      {!!draft.length && (
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            if (await confirmAction("Discard all unsent task drafts in this tab?")) edit([]);
          }}
        >
          Clear drafts
        </button>
      )}
      {!!receipts.length && (
        <>
          <h4>Results · this page</h4>
          <button type="button" disabled={busy} onClick={clearResults}>
            Clear results
          </button>
          {receipts.map((r, i) => (
            <article key={r.chat ? JSON.stringify([r.chat.machineId, r.chat.kind, r.chat.id]) : i}>
              <strong>
                {r.name} · {r.kind}
              </strong>
              {r.chat ? (
                <Outcome
                  row={rows.find(
                    (row) => row.machineId === r.chat?.machineId && row.kind === r.kind && row.id === r.chat.id,
                  )}
                  chat={r.chat}
                  open={open}
                />
              ) : (
                <p>{r.error || "Starting…"}</p>
              )}
            </article>
          ))}
        </>
      )}
    </div>
  );
}
