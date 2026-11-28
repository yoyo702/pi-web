/** Mobile browsers can retain an OPEN EventSource after suspending its socket. */
export function subscribePageResume(
  resume: () => void,
  page: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> = document,
  browser: Pick<Window, "addEventListener" | "removeEventListener"> = window,
) {
  let lastResume = -Infinity;
  const handle = () => {
    if (page.visibilityState !== "visible" || Date.now() - lastResume < 500) return;
    lastResume = Date.now();
    resume();
  };
  page.addEventListener("visibilitychange", handle);
  for (const event of ["focus", "online", "pageshow"]) browser.addEventListener(event, handle);
  return () => {
    page.removeEventListener("visibilitychange", handle);
    for (const event of ["focus", "online", "pageshow"]) browser.removeEventListener(event, handle);
  };
}
