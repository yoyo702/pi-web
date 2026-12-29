// Pi runs in a process of its own (server/pi-runtime-child.cjs), which loads the same modules as the web
// process. What only one of them may have lives in the web process: Bots, the dispatchers of wakes, locks that
// pages and tools share. There, `webProcess()` is undefined; in Pi's process a function of such a module passes
// its call on, to the one of that name in lib/pi-runtime-calls.ts.
export interface WebProcess {
  /** In order with the events of the sessions; nobody waits for it. */
  tell(name: string, ...args: unknown[]): void;
  /** `answer` is what the other side can ask back while the call lasts. */
  call(name: string, args: unknown[], options?: { signal?: AbortSignal; answer?(input: unknown): Promise<unknown> }): Promise<unknown>;
}
declare global { var __piWebProcess: WebProcess | undefined }

export const webProcess = (): WebProcess | undefined => globalThis.__piWebProcess;
