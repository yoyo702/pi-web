"use client";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  builtins,
  handoffText,
  parsePlan,
  ready,
  step,
  type Outcome,
  type Plan,
  type PlanStep,
} from "@/lib/workflow-plan";
import { BackgroundRun } from "./BackgroundRun";
import { destinations, launch } from "@/lib/hub-launch-service";
import { confirmAction } from "@/lib/confirm-action";
import { readMachine } from "@/lib/hub-read-client";
import type { HubRecent } from "@/lib/hub-shell";
import type { HubRow } from "@/lib/hub-reader";

type Run = {
  target: string;
  attempts: number;
  started?: number;
  chat?: HubRecent;
  pending?: boolean;
  result?: Outcome;
  output?: string;
};
type State = { plan: Plan; runs: Run[] };
const key = "pi-web:workflow:tab:1";
const savedKey = "pi-web:workflow:templates:1";
const listeners = new Set<() => void>();
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
let current: State | undefined;
function snapshot(): State {
  if (!current) {
    try {
      const raw = JSON.parse(sessionStorage.getItem(key) || "null");
      if (
        raw &&
        Array.isArray(raw.runs) &&
        raw.runs.length === raw.plan.steps.length &&
        raw.runs.every(
          (r: Run) =>
            r &&
            typeof r.target === "string" &&
            Number.isInteger(r.attempts) &&
            r.attempts >= 0 &&
            r.attempts <= 4 &&
            (r.output === undefined || typeof r.output === "string") &&
            (r.result === undefined || r.result === "completed" || r.result === "failed") &&
            (!r.chat ||
              (typeof r.chat.id === "string" &&
                typeof r.chat.cwd === "string" &&
                typeof r.chat.machineId === "string")),
        )
      )
        current = { plan: parsePlan(raw.plan), runs: raw.runs };
    } catch {
      /* Private storage may be unavailable. */
    }
    current ??= fresh(builtins[0]);
  }
  return current;
}
function fresh(plan: Plan) {
  return { plan, runs: plan.steps.map(() => ({ target: "", attempts: 0 })) };
}
function save(next: State) {
  current = next;
  try {
    sessionStorage.setItem(key, JSON.stringify(next));
  } catch {
    /* Keep the live tab usable. */
  }
  listeners.forEach((f) => f());
}
function templates(): Plan[] {
  try {
    return JSON.parse(localStorage.getItem(savedKey) || "[]")
      .slice(0, 20)
      .map(parsePlan);
  } catch {
    return [];
  }
}
type Props = {
  choices: ReturnType<typeof destinations>;
  rows: (HubRecent & HubRow)[];
  open: (chat: HubRecent) => void;
};
export function Workflow({ choices, rows, open }: Props) {
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  const { plan, runs } = state;
  const [custom, setCustom] = useState(templates);
  const [json, setJson] = useState("");
  const [note, tell] = useState("");
  const [waiting, setWaiting] = useState(false);
  // Never persist permission to launch. Only the visible, mounted panel may advance a plan.
  const [auto, setAuto] = useState(false);

  const locked = auto || runs.some((r) => r.attempts);
  function status(chat?: HubRecent) {
    return (
      chat &&
      rows.find((r) => r.machineId === chat.machineId && r.cwd === chat.cwd && r.kind === chat.kind && r.id === chat.id)
    );
  }
  async function approvePlan() {
    if (locked || waiting || snapshot() !== state) return;
    try {
      parsePlan(plan);
    } catch {
      tell("Check the workflow before starting.");
      return;
    }
    const targets = runs.map((r) => choices.find((c) => c.key === r.target));
    if (targets.some((t) => !t)) {
      tell("Choose an online destination for every step.");
      return;
    }
    const list = plan.steps
      .map((s, i) =>
        [
          i + 1,
          targets[i]?.name,
          targets[i]?.cwd,
          s.kind,
          s.model || "default",
          s.manual ? "manual" : "automatic",
          s.after.length ? s.when + " after " + s.after.map((n) => n + 1).join(",") : "independent",
          handoffText({ ...s, after: [] }, []),
        ].join(" · "),
      )
      .join("\n\n");
    if (
      (await confirmAction(
        "Run this workflow while the panel stays open? Agent calls may incur costs. Each automatic step can start once. Dependent steps receive report excerpts, including across machines. No automatic retries.\n\n" +
          list,
      )) &&
      snapshot() === state
    ) {
      setAuto(true);
      tell("");
    }
  }
  function pause(message: string) {
    setAuto(false);
    tell(message);
  }
  useEffect(() => {
    if (!auto) return;
    const stop = () => {
      if (document.hidden) pause("Paused in background. Review remaining steps manually.");
    };
    document.addEventListener("visibilitychange", stop);
    if (document.hidden) stop();
    const timer = window.setInterval(() => {
      if (snapshot() !== state || document.hidden || waiting) return;
      const active = runs.findIndex((r) => r.attempts && !r.result);
      if (active >= 0) {
        const run = runs[active],
          row = status(run.chat);
        if (
          run.pending ||
          !run.started ||
          Date.now() - run.started > plan.steps[active].minutes * 60000 ||
          !choices.some((c) => c.key === run.target)
        ) {
          pause("Check the running chat. Automatic steps paused.");
          return;
        }
        if (row?.state === "completed" || row?.state === "failed") void collect(active, row.state);
        return;
      }
      const i = plan.steps.findIndex(
        (s, n) =>
          !runs[n].attempts &&
          ready(
            s,
            runs.map((r) => r.result),
          ),
      );
      if (i < 0) {
        pause("Finished all eligible steps.");
        return;
      }
      if (plan.steps[i].manual) {
        pause("Manual approval required for step " + (i + 1) + ".");
        return;
      }
      if (!choices.some((c) => c.key === runs[i].target)) {
        pause("Destination offline.");
        return;
      }
      void start(
        i,
        handoffText(
          plan.steps[i],
          runs.map((r) => r.output ?? ""),
        ),
        true,
      );
    }, 500);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", stop);
    };
  });

  function replace(plan: Plan) {
    save(fresh(plan));
    tell("");
    setJson("");
  }
  async function reset(plan: Plan) {
    if (locked && !(await confirmAction("Clear this workflow's local receipts? Running chats will continue."))) return;
    replace(plan);
  }
  function store() {
    try {
      const valid = parsePlan(plan);
      const list = [valid, ...custom.filter((p) => p.name !== valid.name)];
      if (list.length > 20) throw Error("Template limit reached.");
      localStorage.setItem(savedKey, JSON.stringify(list));
      setCustom(list);
      tell("Saved in this browser.");
    } catch {
      tell("Cannot save. Check name, instructions, model, limits and browser storage.");
    }
  }
  function patch(i: number, change: Partial<Run>) {
    const latest = snapshot();
    save({ ...latest, runs: latest.runs.map((r, j) => (j === i ? { ...r, ...change } : r)) });
  }
  function edit(i: number, change: Partial<PlanStep>) {
    save({ runs, plan: { ...plan, steps: plan.steps.map((s, j) => (j === i ? { ...s, ...change } : s)) } });
  }
  async function start(i: number, text: string, approved = false) {
    const r = runs[i],
      s = plan.steps[i],
      target = choices.find((c) => c.key === r.target);
    if (
      !target ||
      waiting ||
      r.pending ||
      r.attempts > s.retries ||
      !ready(
        s,
        runs.map((r) => r.result),
      )
    )
      return;
    try {
      parsePlan(plan);
    } catch {
      tell("Check all instructions, model names, time and retry limits.");
      return;
    }
    setWaiting(true);
    tell("");
    try {
      if (
        (!approved &&
          !(await confirmAction(
            "Start step " +
              (i + 1) +
              " on " +
              target.name +
              " · " +
              s.kind +
              "? Review everything sent to the destination.\n\n" +
              text,
          ))) ||
        snapshot() !== state
      )
        return;
      const attempt = { target: r.target, attempts: r.attempts + 1, started: Date.now(), pending: true };
      patch(i, { ...attempt, result: undefined, output: undefined, chat: undefined });
      const token = snapshot().runs[i];
      const chat = await launch(target, s.kind, text, s.model);
      if (snapshot().runs[i] === token) patch(i, { chat, pending: false });
    } catch {
      pause("Start unconfirmed. Check recent chats on the target machine. No automatic retries.");
    } finally {
      setWaiting(false);
    }
  }
  async function collect(i: number, result: Outcome) {
    const run = runs[i],
      chat = run.chat!;
    setWaiting(true);
    try {
      const preview = await readMachine(
        { type: "preview", workflowResult: result, kind: chat.kind, id: chat.id, cwd: chat.cwd },
        AbortSignal.timeout(12000),
        chat.machineId,
      );
      const output = preview.messages
        ?.filter((m) => m.role === "assistant")
        .at(-1)
        ?.text.slice(-6000);
      if (!output && result === "completed") throw Error();
      const excerpt = output && preview.truncated ? "[Excerpt · end of response]\n" + output : output;
      if (snapshot() === state) patch(i, { result, output: excerpt || "Failed without a response." });
    } catch {
      pause("Response unavailable. Check the chat before continuing.");
    } finally {
      setWaiting(false);
    }
  }
  return (
    <details
      className="workflow"
      onToggle={(e) => {
        if (auto && !e.currentTarget.open) pause("Paused. Running chats continue.");
      }}
    >
      <summary>Workflows · {plan.name}</summary>
      <p>Closing pauses browser automation. Started chats continue. Receipts stay in this tab.</p>
      <nav aria-label="Workflow steps">
        {runs.map((run, i) => (
          <button
            key={i}
            type="button"
            data-state={run.result ?? status(run.chat)?.state}
            title={plan.steps[i].text.slice(0, 100)}
            onClick={(e) =>
              e.currentTarget
                .closest(".workflow")
                ?.querySelector('[data-step="' + i + '"]')
                ?.scrollIntoView({ block: "nearest" })
            }
          >
            {i + 1} · {run.result ?? (run.pending ? "Check launch" : (status(run.chat)?.state ?? plan.steps[i].kind))}
          </button>
        ))}
      </nav>
      <WorkflowMap steps={plan.steps} locked={locked || waiting} edit={edit} />
      <select
        aria-label="Workflow template"
        value=""
        disabled={waiting || auto}
        onChange={(e) => reset([...builtins, ...custom][Number(e.target.value)])}
      >
        <option disabled value="">
          Load a template
        </option>
        {[...builtins, ...custom].map((p, i) => (
          <option key={i} value={i}>
            {i < builtins.length ? "" : "Saved · "}
            {p.name}
          </option>
        ))}
      </select>
      <input
        aria-label="Workflow name"
        value={plan.name}
        maxLength={80}
        disabled={locked}
        onChange={(e) => save({ runs, plan: { ...plan, name: e.target.value } })}
      />
      <button onClick={store}>Save workflow</button>
      <button disabled={waiting || auto} onClick={() => reset(plan)}>
        Reset run
      </button>
      {custom.some((p) => p.name === plan.name) && (
        <button
          onClick={async () => {
            if (!(await confirmAction("Remove saved workflow " + plan.name + "? This run is unaffected."))) return;
            try {
              const list = custom.filter((p) => p.name !== plan.name);
              localStorage.setItem(savedKey, JSON.stringify(list));
              setCustom(list);
            } catch {
              tell("Cannot remove the saved workflow.");
            }
          }}
        >
          Remove template
        </button>
      )}
      {auto ? (
        <button onClick={() => pause("Paused. Running chats continue.")}>Pause workflow</button>
      ) : (
        !locked && (
          <button disabled={waiting} onClick={approvePlan}>
            Review automatic run
          </button>
        )
      )}
      <BackgroundRun
        plan={plan}
        targets={runs.map((r) => choices.find((c) => c.key === r.target))}
        locked={locked || waiting}
        open={open}
      />
      <details>
        <summary>Import / export JSON</summary>
        <textarea
          aria-label="Workflow JSON"
          value={json}
          onChange={(e) => setJson(e.target.value)}
          rows={7}
          maxLength={100000}
        />
        <button onClick={() => setJson(JSON.stringify(plan, null, 2))}>Export template</button>
        <button
          disabled={waiting || auto}
          onClick={() => {
            try {
              void reset(parsePlan(JSON.parse(json)));
            } catch {
              tell("Invalid workflow JSON.");
            }
          }}
        >
          Load without running
        </button>
      </details>
      {note && <p role="status">{note}</p>}
      {plan.steps.map((s, i) => {
        const run = runs[i],
          chat = run.chat;
        const row = status(chat);
        const done = row?.state === "completed" || row?.state === "failed";
        const valid = ready(
          s,
          runs.map((r) => r.result),
        );
        const text = handoffText(
          s,
          runs.map((r) => r.output ?? ""),
        );
        const consumed = plan.steps.some((other, n) => other.after.includes(i) && runs[n].attempts > 0);
        return (
          <section data-step={i} key={i}>
            <strong>
              Step {i + 1} ·{" "}
              {run.result ??
                (run.pending
                  ? "Unconfirmed"
                  : chat
                    ? (row?.state ?? "Check chat")
                    : valid
                      ? "Ready"
                      : "Waiting for dependencies")}
            </strong>
            <select
              aria-label={"Step " + (i + 1) + " project"}
              disabled={waiting || auto || !!run.attempts}
              value={run.target}
              onChange={(e) => patch(i, { target: e.target.value })}
            >
              <option value="">Choose machine and project</option>
              {run.target && !choices.some((c) => c.key === run.target) && <option value={run.target}>Offline</option>}
              {choices.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.name}
                </option>
              ))}
            </select>
            <select
              aria-label={"Step " + (i + 1) + " agent"}
              disabled={locked}
              value={s.kind}
              onChange={(e) => edit(i, { kind: e.target.value as PlanStep["kind"] })}
            >
              <option value="codex">Codex</option>
              <option value="claude">Claude</option>
            </select>
            <input
              placeholder="Optional skill name"
              aria-label={"Step " + (i + 1) + " skill"}
              disabled={locked}
              maxLength={64}
              value={s.skill ?? ""}
              onChange={(e) => edit(i, { skill: e.target.value })}
            />
            <input
              placeholder="Default model"
              aria-label={"Step " + (i + 1) + " model"}
              disabled={locked}
              value={s.model}
              onChange={(e) => edit(i, { model: e.target.value })}
            />
            <textarea
              aria-label={"Step " + (i + 1) + " instructions"}
              rows={3}
              maxLength={8000}
              disabled={locked}
              value={s.text}
              onChange={(e) => edit(i, { text: e.target.value })}
            />
            <label>
              <input
                type="checkbox"
                disabled={locked}
                checked={!!s.manual}
                onChange={(e) => edit(i, { manual: e.target.checked })}
              />{" "}
              Require manual approval
            </label>
            <details>
              <summary>
                After {s.after.length ? s.after.map((n) => n + 1).join(", ") + " · " + s.when : "approval"} ·{" "}
                {s.retries} {s.retries === 1 ? "retry" : "retries"} · {s.minutes} min auto limit
              </summary>
              {plan.steps.slice(0, i).map((_, n) => (
                <label key={n}>
                  <input
                    type="checkbox"
                    disabled={locked}
                    checked={s.after.includes(n)}
                    onChange={(e) => {
                      const after = e.target.checked ? [...s.after, n] : s.after.filter((v) => v !== n);
                      edit(i, { after, when: after.length ? s.when : "success" });
                    }}
                  />
                  Step {n + 1}
                </label>
              ))}
              {!!s.after.length && (
                <select
                  aria-label="Condition"
                  disabled={locked}
                  value={s.when}
                  onChange={(e) => edit(i, { when: e.target.value as PlanStep["when"] })}
                >
                  <option value="success">All succeeded</option>
                  <option value="failure">Any failed</option>
                </select>
              )}
              <label>
                Retries{" "}
                <input
                  type="number"
                  min={0}
                  max={3}
                  disabled={locked}
                  value={s.retries}
                  onChange={(e) => edit(i, { retries: Number(e.target.value) })}
                />
              </label>
              <label>
                Pause automation after (min){" "}
                <input
                  type="number"
                  min={1}
                  max={240}
                  disabled={locked}
                  value={s.minutes}
                  onChange={(e) => edit(i, { minutes: Number(e.target.value) })}
                />
              </label>
            </details>
            {!!s.after.length && valid && <p>{text.slice(handoffText({ ...s, after: [] }, []).length)}</p>}
            {chat && <button onClick={() => open(chat)}>Open step chat</button>}
            {run.started && !run.result && !done && Date.now() - run.started > s.minutes * 60000 && (
              <small>Review overdue. Check the chat before continuing.</small>
            )}
            {run.pending && (
              <button
                disabled={waiting || auto}
                onClick={async () => {
                  if (
                    (await confirmAction(
                      "Have you checked the target machine and confirmed this step did not start?",
                    )) &&
                    snapshot() === state
                  )
                    patch(i, { pending: false, result: "failed", output: "Launch not confirmed." });
                }}
              >
                Confirm launch failed
              </button>
            )}
            {done && !auto && !run.result && (
              <button disabled={waiting} onClick={() => collect(i, row!.state as Outcome)}>
                Collect response
              </button>
            )}
            {run.result && (
              <textarea
                aria-label={"Step " + (i + 1) + " handoff"}
                rows={3}
                disabled={consumed || auto}
                maxLength={6000}
                value={run.output ?? ""}
                onChange={(e) => patch(i, { output: e.target.value })}
              />
            )}
            {(!run.attempts || run.result === "failed") && !consumed && (
              <button
                disabled={
                  auto || waiting || !valid || run.attempts > s.retries || !choices.some((c) => c.key === run.target)
                }
                onClick={() => start(i, text)}
              >
                {run.attempts ? "Retry" : "Approve"} step {i + 1}
              </button>
            )}
          </section>
        );
      })}
      {!locked && (
        <>
          <button
            disabled={runs.length >= 8}
            onClick={() =>
              save({
                plan: { ...plan, steps: [...plan.steps, step("", [runs.length - 1])] },
                runs: [...runs, { attempts: 0, target: "" }],
              })
            }
          >
            Add step
          </button>
          <button
            disabled={runs.length === 1}
            onClick={() => save({ plan: { ...plan, steps: plan.steps.slice(0, -1) }, runs: runs.slice(0, -1) })}
          >
            Remove last step
          </button>
        </>
      )}
    </details>
  );
}

function WorkflowMap({
  steps,
  locked,
  edit,
}: {
  steps: PlanStep[];
  locked: boolean;
  edit: (i: number, change: Partial<PlanStep>) => void;
}) {
  const [from, select] = useState<number>();
  const source = from !== undefined && from < steps.length ? from : undefined;
  const depth: number[] = [];
  for (const s of steps) depth.push(s.after.length ? 1 + Math.max(...s.after.map((n) => depth[n])) : 0);
  const points = depth.map((d, i) => ({ x: d * 130 + 4, y: depth.slice(0, i).filter((v) => v === d).length * 62 + 4 }));
  const width = Math.max(...points.map((p) => p.x)) + 118,
    height = Math.max(...points.map((p) => p.y)) + 54;
  return (
    <details
      onToggle={(e) => {
        if (!e.currentTarget.open) select(undefined);
      }}
    >
      <summary>Dependency map</summary>
      <p>
        {locked
          ? "Editing locked during a run."
          : source === undefined
            ? "Pick a source, then a later step to add or remove a dependency."
            : "From step " + (source + 1) + " · select a destination or tap again to cancel."}
      </p>
      <div style={{ overflow: "auto", maxWidth: "100%" }}>
        <div style={{ position: "relative", width, height }}>
          <svg aria-hidden width={width} height={height}>
            {steps.flatMap((s, i) =>
              s.after.map((n) => {
                const x = points[n].x + 108,
                  y = points[n].y + 22,
                  a = points[i].x,
                  b = points[i].y + 22;
                return (
                  <path
                    key={n + "-" + i}
                    d={`M${x} ${y} C${x + 15} ${y} ${a - 15} ${b} ${a} ${b}`}
                    stroke="currentColor"
                    strokeDasharray={s.when === "failure" ? "4 3" : undefined}
                    fill="none"
                    strokeWidth={source === n ? 3 : 1.5}
                  />
                );
              }),
            )}
          </svg>
          {steps.map((s, i) => (
            <button
              key={i}
              disabled={locked || (source !== undefined && i < source)}
              aria-pressed={source === i}
              aria-label={"Link step " + (i + 1)}
              title={s.text}
              style={{
                position: "absolute",
                left: points[i].x,
                top: points[i].y,
                width: 108,
                height: 44,
                background: "Canvas",
                color: "CanvasText",
                outline: source === i ? "2px solid currentColor" : undefined,
              }}
              onClick={() => {
                if (source === undefined) return select(i);
                if (source < i) {
                  const after = s.after.includes(source)
                    ? s.after.filter((n) => n !== source)
                    : [...s.after, source].sort((a, b) => a - b);
                  edit(i, { after, when: after.length ? s.when : "success" });
                }
                select(undefined);
              }}
            >
              {i + 1} · {s.kind}
              <br />
              {s.after.length ? s.when : "start"}
            </button>
          ))}
        </div>
      </div>
    </details>
  );
}
