/** A live (but idle) runtime can still browse a pinned branch. */
export function sessionAdvancing(snapshot: { running: boolean; state?: unknown } | null) {
  if (!snapshot?.running || !snapshot.state) return false;
  const state = snapshot.state as Record<string, unknown>;
  return Boolean(state.isStreaming || state.isPromptRunning || state.isBashRunning || state.isCompacting);
}
