import { projectKey, type HubMachine, type HubRecent } from "@/lib/hub-shell";
import { refreshTasks } from "@/lib/hub-task-store";
import { nodeApi } from "@/lib/workspace-scope";

export function destinations(machines: HubMachine[]) {
  return machines.flatMap((m) =>
    m.connection === "online"
      ? m.projects.map((p) => ({
          key: JSON.stringify([m.id, p.projectRoot, p.cwd]),
          machineId: m.id,
          cwd: p.cwd,
          projectRoot: p.projectRoot,
          name: m.name + " · " + p.label,
        }))
      : [],
  );
}
type Destination = ReturnType<typeof destinations>[number];
type Agent = "codex" | "claude";
export type Job = { unconfirmed?: boolean; key: string; kind: Agent; text: string };
type Result = { name: string; kind: Agent; chat?: HubRecent; error?: string };
const listeners = new Set<() => void>();
export const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => {
    listeners.delete(f);
  };
};
let results: Result[] = [];
export const snapshot = () => results;
function publish(rows: Result[]) {
  results = rows;
  listeners.forEach((f) => f());
}

// Keep launch receipts across panel changes, without persisting prompts or replaying POSTs.
export async function launch(target: Destination, kind: Agent, text: string, model?: string) {
  const row = { name: target.name, kind };
  publish([row, ...results].slice(0, 24));
  try {
    const response = await fetch(nodeApi(target.machineId, "/api/" + kind + "/chat"), {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(60000),
      body: JSON.stringify({
        cwd: target.cwd,
        ...(model ? {model} : {}),
        text,
        ...(kind === "codex"
          ? { approvalPolicy: "untrusted", clientMessageId: crypto.randomUUID() }
          : { permissionMode: "default", uuid: crypto.randomUUID() }),
      }),
    });
    if (!response.ok) throw Error(String(response.status));
    const body = await response.json();
    const id = kind === "codex" ? body.threadId : body.sessionId;
    if (typeof id !== "string" || !id) throw Error();
    const chat = {
      machineId: target.machineId,
      cwd: target.cwd,
      projectRoot: target.projectRoot,
      id,
      kind,
      title: text.slice(0, 90),
      updatedAt: Date.now(),
    };
    publish(results.map((r) => (r === row ? { ...r, chat } : r)));
    refreshTasks(target.machineId);
    return chat;
  } catch (err) {
    const code = err instanceof Error && /^\d{3}$/.test(err.message) ? " (" + err.message + ")" : "";
    const error = "Start unconfirmed" + code + ". Check recent chats before retrying.";
    publish(results.map((r) => (r === row ? { ...r, error } : r)));
    throw Error(error);
  }
}

export function clearResults() {
  publish([]);
}
const draftKey = "pi-web:hub:launch-draft:v1";
function restore(): Job[] {
  try {
    const rows = JSON.parse(sessionStorage.getItem(draftKey) || "[]");
    if (
      Array.isArray(rows) &&
      rows.length <= 4 &&
      rows.every(
        (j) =>
          j &&
          typeof j.key === "string" &&
          typeof j.text === "string" &&
          j.text.length <= 16000 &&
          ["codex", "claude"].includes(j.kind),
      )
    )
      return rows;
  } catch {
    /* In-memory recovery remains available. */
  }
  return [];
}
let draft: Job[] | undefined;
export function getDraft() {
  return (draft ??= restore());
}
export function edit(rows: Job[]) {
  draft = rows;
  try {
    if (rows.length) sessionStorage.setItem(draftKey, JSON.stringify(rows));
    else sessionStorage.removeItem(draftKey);
  } catch {
    /* The tab still retains the draft while mounted. */
  }
  listeners.forEach((f) => f());
}

export function initialJob(machines: HubMachine[], initial?: string, project?: string): Job {
  const choices = destinations(machines);
  const match = choices.find(
    (c) => (!initial || initial === c.machineId) && (!project || project === projectKey(c.machineId, c.projectRoot)),
  );
  return { key: match?.key ?? "", kind: "codex", text: "" };
}

// Mark before POST so even a reload during submission cannot silently replay a task.
export async function submitJobs(rows: Job[], targets: (Destination | undefined)[], only?: number) {
  if (
    rows.some(
      (job, i) =>
        (only === undefined || i === only) &&
        (job.unconfirmed || !job.text.trim() || !targets[i] || targets[i]?.key !== job.key),
    )
  )
    return;
  const marked = rows.map((j, i) => (only === undefined || i === only ? { ...j, unconfirmed: true } : j));
  edit(marked);
  await Promise.allSettled(
    marked.map(async (job, i) => {
      if (only !== undefined && i !== only) return;
      await launch(targets[i]!, job.kind, job.text.trim());
      edit(getDraft().filter((j) => j !== job));
    }),
  );
}
