"use client";
import { useEffect, useState } from "react";
import { hubRequest } from "@/lib/hub-client";
import { confirmAction } from "@/lib/confirm-action";
import { parsePlan, type Plan } from "@/lib/workflow-plan";
import type { HubRecent } from "@/lib/hub-shell";
import type { destinations } from "@/lib/hub-launch-service";

type Row = Omit<HubRecent, "id" | "updatedAt" | "title"> & {
  id?: string;
  attempts: number;
  state: string;
  output?: string;
};
type Snapshot = {
  run: {
    name: string;
    revision: string;
    phase: string;
    limit: number;
    budget?: number;
    estimate?: number;
    steps: Row[];
    note: string;
  } | null;
};
type Props = {
  plan: Plan;
  targets: (ReturnType<typeof destinations>[number] | undefined)[];
  locked: boolean;
  open: (chat: HubRecent) => void;
};

export function BackgroundRun({ plan, targets, locked, open }: Props) {
  const [expanded, expand] = useState(false);
  const [current, set] = useState<Snapshot>();
  const [cap, setCap] = useState("");
  const [rate, setRate] = useState("");
  const cents = Math.round(Number(cap) * 100),
    price = Math.round(Number(rate) * 100);
  const [budget, limit] = useState(8);
  const [error, report] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, reload] = useState(0);
  useEffect(() => {
    if (!expanded || busy) return;
    let gone = false,
      timer = 0;
    async function sync() {
      try {
        const result = await hubRequest<Snapshot>("GET", "workflow");
        if (!gone) {
          set(result);
          report("");
        }
      } catch {
        if (!gone) report("Cannot read background runs. Check the Hub version and connection.");
      }
      if (!gone) timer = window.setTimeout(sync, 6000);
    }
    void sync();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [expanded, busy, refresh]);
  const run = current?.run;
  async function change(action: string) {
    if (busy) return;
    setBusy(true);
    report("");
    try {
      if (action === "start") {
        parsePlan(plan);
        if (locked || targets.some((t) => !t)) throw Error("Select an online project for each step.");
        const instructions = plan.steps
          .map((s, i) =>
            [
              i + 1,
              targets[i]?.name,
              targets[i]?.cwd,
              s.kind,
              s.model || "default",
              s.manual ? "approval" : "automatic",
              s.retries + " retries",
              s.after.length ? s.when + " after " + s.after.map((n) => n + 1).join(",") : "independent",
              (s.skill ? "$" + s.skill + " · " : "") + s.text,
            ].join(" · "),
          )
          .join("\n\n");
        if (
          !(await confirmAction(
            "Run on the Hub for up to 24 hours, including after closing the browser or restarting the Hub? Instructions and reply excerpts stay on the Hub until cleared. Dependent steps share excerpts across machines. Confirmed failures can retry. Up to " +
              budget +
              " launches, including retries." +
              (cap
                ? " Estimate $" + (price / 100).toFixed(2) + " per launch, limit $" + (cents / 100).toFixed(2) + "."
                : "") +
              " This does not cap charges.\n\n" +
              instructions,
          ))
        )
          return;
      } else if (
        action !== "pause" &&
        !(await confirmAction(
          action === "clear"
            ? "Clear saved results? Check unconfirmed launches first. Running chats will continue."
            : action === "approve"
              ? run?.note || "Approve this step?"
              : "Resume the approved plan and renew the current step timer?",
        ))
      )
        return;
      set(
        await hubRequest<Snapshot>("POST", "workflow", {
          action,
          confirm: true,
          revision: run?.revision,
          ...(action === "start"
            ? { plan, targets, limit: budget, ...(cap ? { budget: cents, estimate: price } : {}) }
            : {}),
        }),
      );
    } catch (e) {
      report(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }
  return (
    <details onToggle={(e) => expand(e.currentTarget.open)}>
      <summary>Hub background run{run ? " · " + run.phase : ""}</summary>
      <p>One shared run. Continues after closing this panel. Pause stops new launches only.</p>
      {error && <p role="alert">{error}</p>}
      {run ? (
        <>
          <strong>
            {run.name} · {run.phase} · {run.steps.reduce((n, r) => n + r.attempts, 0)}/{run.limit} launches
          </strong>
          {run.budget && run.estimate && (
            <p>
              Estimated spend ${((run.steps.reduce((n, r) => n + r.attempts, 0) * run.estimate) / 100).toFixed(2)} / $
              {(run.budget / 100).toFixed(2)}
            </p>
          )}
          <p>{run.note}</p>
          {run.steps.map((s, i) => (
            <div key={i}>
              <p>
                {i + 1} ·{" "}
                {targets.find((t) => t?.machineId === s.machineId && t.cwd === s.cwd)?.name ??
                  s.machineId + " · " + s.cwd}{" "}
                · {s.kind} · {s.state}
              </p>
              {s.id && (
                <button onClick={() => open({ ...s, id: s.id!, title: run.name, updatedAt: Date.now() })}>
                  Open chat {i + 1}
                </button>
              )}
              {s.output && (
                <details>
                  <summary>Result {i + 1}</summary>
                  <p>{s.output}</p>
                </details>
              )}
            </div>
          ))}
          {run.phase === "running" ? (
            <button disabled={busy} onClick={() => change("pause")}>
              Pause background run
            </button>
          ) : (
            <>
              {run.phase === "paused" && (
                <button disabled={busy} onClick={() => change("resume")}>
                  Resume background run
                </button>
              )}
              {run.phase === "approval" && (
                <button disabled={busy} onClick={() => change("approve")}>
                  Approve next step
                </button>
              )}
              <button disabled={busy} onClick={() => change("clear")}>
                Clear background run
              </button>
            </>
          )}
        </>
      ) : (
        current && (
          <>
            <label>
              Max launches{" "}
              <input type="number" min={1} max={32} value={budget} onChange={(e) => limit(Number(e.target.value))} />
            </label>
            <label>
              Estimated spend limit (USD, optional)
              <input type="number" min="0.01" step="0.01" value={cap} onChange={(e) => setCap(e.target.value)} />
            </label>
            {cap && (
              <label>
                Reserve per launch (USD, including retries)
                <input type="number" min="0.01" step="0.01" value={rate} onChange={(e) => setRate(e.target.value)} />
                Actual charges may differ.
              </label>
            )}
            <button
              disabled={
                busy ||
                locked ||
                (!!cap &&
                  (!Number.isSafeInteger(cents) || !Number.isSafeInteger(price) || price < 1 || price > cents)) ||
                !Number.isInteger(budget) ||
                budget < 1 ||
                budget > 32
              }
              onClick={() => change("start")}
            >
              Review background run
            </button>
          </>
        )
      )}
      <button disabled={busy} onClick={() => reload((n) => n + 1)}>
        Refresh run
      </button>
    </details>
  );
}
