/** Mobile browsers can retain an OPEN EventSource after suspending its socket. */
export function subscribePageResume(
  resume: () => void,
  page: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> = document,
  browser: Pick<Window, "addEventListener" | "removeEventListener"> & { navigator?: Navigator } = window,
  includeFocus = true,
  debounceMs = 500,
) {
  let lastResume = -Infinity;
  const handle = () => {
    if (page.visibilityState !== "visible" || Date.now() - lastResume < debounceMs) return;
    lastResume = Date.now();
    resume();
  };
  // Wi-Fi ↔ cellular switches can leave navigator.onLine true throughout.
  const network = (browser.navigator as (Navigator & { connection?: EventTarget }) | undefined)?.connection;
  const events = includeFocus ? ["focus", "online", "pageshow"] : ["online", "pageshow"];
  network?.addEventListener("change", handle);
  page.addEventListener("visibilitychange", handle);
  for (const event of events) browser.addEventListener(event, handle);
  return () => {
    network?.removeEventListener("change", handle);
    page.removeEventListener("visibilitychange", handle);
    for (const event of events) browser.removeEventListener(event, handle);
  };
}
