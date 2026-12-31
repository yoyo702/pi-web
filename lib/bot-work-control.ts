import { setTimeout as delay } from "node:timers/promises";
import { conflict } from "./http-error";
import type { WorkerEvent, WorkerSession } from "./bot-engines";

type End = Extract<WorkerEvent, { type: "end" }>;
export type StopState = {
  session?: WorkerSession;
  starting?: boolean;
  stopping?: boolean;
  pendingEnd?: End;
  checks?: AbortController;
  checkRun?: Promise<unknown>;
};

/** Interrupt acknowledgements can precede turn completion. Keep ownership until both
 * the worker and any verification process have actually stopped. */
export async function stopWorker(state: StopState, onEnd: (event: End) => void) {
  const { session } = state;
  if (!session || state.stopping) throw conflict("Worker is starting or stopping");
  state.stopping = true;
  try {
    if (state.starting || session.busy()) {
      const timeout = AbortSignal.timeout(10_000);
      await Promise.race([
        session.stop(),
        new Promise<never>((_, reject) => timeout.addEventListener("abort", () => reject(conflict("Worker stop timed out")), { once: true })),
      ]);
      while (session.busy()) {
        if (timeout.aborted) throw conflict("Worker is still running");
        await delay(25);
      }
    }
    if (state.pendingEnd && !["stopped", "interrupted"].includes(state.pendingEnd.status))
      throw conflict("Worker already finished");
    if (state.checks) {
      state.checks.abort();
      await state.checkRun;
    }
  } catch (error) {
    state.stopping = false;
    const end = state.pendingEnd;
    state.pendingEnd = undefined;
    if (end) onEnd(end);
    throw error;
  }
}
