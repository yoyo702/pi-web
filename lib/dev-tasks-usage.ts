// Model usage of development tasks (phase 3): assistant messages of a task's pipeline sub-agents
// (attributed at dispatch, see dev-tasks-pipeline-tools.ts spawnFor) and of the main chat while it
// owns an open task (see dev-tasks-extension.ts). Counted in memory per (cwd, task, role) and written
// through the core `addUsage` in batches: every 5 s and immediately when a sub-agent job ends.
// The batch lives in this process only: usage counted in the last few seconds before the process
// exits is lost. Plan-draft role runs (author/reviewer before confirmation) are not counted: drafts
// have no budget or usage. Generic tianforge_subagent_spawn children are not task work either.
import type { DevTaskUsageRole } from "./dev-tasks-types";
import { notifyTaskChange } from "./dev-tasks-notify";

export type UsageCore = {
  addUsage(cwd: string, taskId: string, usage: { calls: number; cost: number; role: DevTaskUsageRole }): unknown;
  list(cwd: string): { tasks: unknown[] };
  /** Optional: the record before a batch, so crossing the budget (a pause) can notify. */
  show?(cwd: string, taskId: string): unknown;
};
type Entry = { core: UsageCore; cwd: string; taskId?: string; sessionId?: string; role: DevTaskUsageRole; calls: number; cost: number; failures: number };
type State = { entries: Map<string, Entry>; timer?: ReturnType<typeof setTimeout> };
// On globalThis so HMR copies of this module share one batch and one timer.
declare global { var __devTasksUsage: State | undefined }
const state = (): State => globalThis.__devTasksUsage ??= { entries: new Map() };

export const USAGE_FLUSH_MS = 5000;
// Transient failures (a busy write lock…) retry on the next tick, for at most ~5 minutes.
const MAX_FAILURES = 60;
const ENDED = ["completed", "cancelled", "reverted"];

/** Provider-reported cost of one assistant message (`usage.cost.total`), 0 when unknown. */
export function messageCost(usage: unknown): number {
  const total = (usage as { cost?: { total?: unknown } } | undefined)?.cost?.total;
  return typeof total === "number" && Number.isFinite(total) && total > 0 ? total : 0;
}

function add(entry: Omit<Entry, "calls" | "cost" | "failures">, calls: number, cost: number) {
  const { entries } = state();
  const key = JSON.stringify([entry.role, entry.cwd, entry.taskId ?? null, entry.sessionId ?? null]);
  const current = entries.get(key);
  if (current) { current.calls += calls; current.cost += cost; current.core = entry.core; }
  else entries.set(key, { ...entry, calls, cost, failures: 0 });
  schedule();
}
function schedule() {
  const current = state();
  if (current.timer || !current.entries.size) return;
  current.timer = setTimeout(() => { current.timer = undefined; flushDevTaskUsage(); }, USAGE_FLUSH_MS);
  current.timer.unref?.();
}

/** One assistant message of a task's sub-agent (`usage`: the message's usage, possibly missing). */
export function recordTaskUsage(core: UsageCore, target: { cwd: string; taskId: string; role: DevTaskUsageRole }, usage: unknown): void {
  add({ core, cwd: target.cwd, taskId: target.taskId, role: target.role }, 1, messageCost(usage));
}
/** One assistant message of a main chat; the chat's task is resolved when the batch is written. */
export function recordMainUsage(core: UsageCore, target: { cwd: string; sessionId: string }, usage: unknown): void {
  add({ core, cwd: target.cwd, sessionId: target.sessionId, role: "main" }, 1, messageCost(usage));
}

type Listed = { schemaVersion?: number; id?: string; status?: string; legacy?: boolean; mainSession?: { engine?: string; id?: string } };
// The chat's single open v2 task (paused ones included: their work still costs). None, or more than
// one (ambiguous), counts for nothing.
// "This chat has no open task" is remembered briefly: such a chat would otherwise make every 5 s flush read and
// parse every task file of the project. A task found is never cached, so a cancel or finish counts at once.
const RESOLVE_TTL_MS = 15_000;
declare global { var __devTasksMainResolved: Map<string, { at: number }> | undefined }
function mainTask(core: UsageCore, cwd: string, sessionId: string, cache: Map<string, Listed[]>): string | null {
  const memo = globalThis.__devTasksMainResolved ??= new Map();
  const key = `${cwd}\0${sessionId}`;
  const known = memo.get(key);
  if (known && Date.now() - known.at < RESOLVE_TTL_MS) return null;
  const taskId = resolveMainTask(core, cwd, sessionId, cache);
  memo.delete(key);
  if (taskId === null) {
    memo.set(key, { at: Date.now() });
    while (memo.size > 200) memo.delete(memo.keys().next().value as string);
  }
  return taskId;
}
function resolveMainTask(core: UsageCore, cwd: string, sessionId: string, cache: Map<string, Listed[]>): string | null {
  let tasks = cache.get(cwd);
  if (!tasks) {
    try { tasks = core.list(cwd).tasks as Listed[]; } catch { tasks = []; }
    cache.set(cwd, tasks);
  }
  const open = tasks.filter((task) => task.schemaVersion === 2 && !task.legacy && task.mainSession?.engine === "pi" && task.mainSession.id === sessionId && !ENDED.includes(task.status ?? ""));
  return open.length === 1 && open[0].id ? open[0].id : null;
}
const permanent = (error: unknown) => {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 400 || status === 404;
};

/** Writes every pending batch now. Failed writes stay pending for the next tick (permanent ones are dropped). */
export function flushDevTaskUsage(): void {
  const current = state();
  if (current.timer) { clearTimeout(current.timer); current.timer = undefined; }
  const pending = [...current.entries.values()];
  current.entries.clear();
  const lists = new Map<string, Listed[]>();
  for (const entry of pending) {
    const taskId = entry.taskId ?? mainTask(entry.core, entry.cwd, entry.sessionId!, lists);
    if (!taskId) continue;
    try {
      let prior: unknown = null;
      try { prior = entry.core.show?.(entry.cwd, taskId) ?? null; } catch { /* only the budget notice needs it */ }
      const updated = entry.core.addUsage(entry.cwd, taskId, { calls: entry.calls, cost: entry.cost, role: entry.role });
      if (prior && updated) notifyTaskChange(prior as never, updated as never, { cwd: entry.cwd });
    }
    catch (error) {
      if (permanent(error) || entry.failures + 1 >= MAX_FAILURES) {
        console.warn(`[dev-tasks usage] dropped ${entry.calls} call(s) for task ${taskId}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      // Keep the batch, resolved to its task, merged with anything counted meanwhile.
      const retry = { ...entry, taskId, failures: entry.failures + 1 };
      const key = JSON.stringify([entry.role, entry.cwd, taskId, null]);
      const later = current.entries.get(key);
      current.entries.set(key, later ? { ...retry, calls: retry.calls + later.calls, cost: retry.cost + later.cost } : retry);
    }
  }
  schedule();
}
/** Number of batches waiting to be written (tests and diagnostics). */
export function pendingDevTaskUsage(): number { return state().entries.size; }
