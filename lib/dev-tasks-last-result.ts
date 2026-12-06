// The latest task-control outcome (cancel, revert) per task id, kept in this browser tab only. The
// composer card disappears once a task is cancelled, so the side tab's control section reads the
// result from here. Bounded; never persisted.
export const MAX_TASK_RESULTS = 20;
const results = new Map<string, string>();
const listeners = new Set<() => void>();
const emit = () => { for (const listener of [...listeners]) listener(); };

export function recordTaskResult(taskId: string, text: string): void {
  results.delete(taskId);
  results.set(taskId, text);
  while (results.size > MAX_TASK_RESULTS) results.delete(results.keys().next().value as string);
  emit();
}
export function taskResult(taskId: string): string | null {
  return results.get(taskId) ?? null;
}
export function clearTaskResult(taskId: string): void {
  if (results.delete(taskId)) emit();
}
export function subscribeTaskResults(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
