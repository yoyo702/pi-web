/** One in-flight request or one pending refresh per visible task list. */
export function pollHubTasks(load: (signal: AbortSignal) => Promise<void>) {
  let timer: number | undefined;
  let controller: AbortController | undefined;
  const stop = () => {
    clearTimeout(timer);
    controller?.abort();
  };
  const run = async () => {
    if (document.hidden) return;
    controller = new AbortController();
    const { signal } = controller;
    try { await load(signal); }
    finally {
      if (!signal.aborted) timer = window.setTimeout(run, 15000);
    }
  };
  const restart = () => { stop(); void run(); };
  document.addEventListener("visibilitychange", restart);
  window.addEventListener("online", restart);
  void run();
  return () => {
    document.removeEventListener("visibilitychange", restart);
    window.removeEventListener("online", restart);
    stop();
  };
}
