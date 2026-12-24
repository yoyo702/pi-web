// Background reconciliation only. Live events, user actions and focus
// handlers still refresh immediately, even during the slow interval.
export function startVisiblePoll(refresh: () => void, interval: number, idleInterval = 60_000, busy?: () => boolean) {
  let lastActivity = Date.now();
  let lastPoll = lastActivity;
  const activity = () => { lastActivity = Date.now(); };
  const tick = () => {
    if (document.visibilityState !== "visible") return;
    const now = Date.now();
    if (now - lastActivity >= 60_000 && now - lastPoll < idleInterval && !busy?.()) return;
    lastPoll = now;
    refresh();
  };
  const events = ["keydown", "pointerdown", "wheel", "focus", "pageshow"];
  for (const event of events) window.addEventListener(event, activity, { passive: true });
  document.addEventListener("visibilitychange", activity);
  const timer = window.setInterval(tick, interval);
  return () => {
    window.clearInterval(timer);
    for (const event of events) window.removeEventListener(event, activity);
    document.removeEventListener("visibilitychange", activity);
  };
}
