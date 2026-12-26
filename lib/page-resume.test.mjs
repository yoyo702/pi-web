import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { subscribePageResume } = await createJiti(import.meta.url).import("./page-resume.ts");

test("resume catches visible pageshow, online, focus and visibility, coalesces bursts and cleans up", (t) => {
  const page = Object.assign(new EventTarget(), { visibilityState: "hidden" });
  const browser = new EventTarget();
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  let resumed = 0;
  const stop = subscribePageResume(() => resumed++, page, browser);
  browser.dispatchEvent(new Event("online"));
  assert.equal(resumed, 0);
  page.visibilityState = "visible";
  page.dispatchEvent(new Event("visibilitychange"));
  browser.dispatchEvent(new Event("focus"));
  browser.dispatchEvent(new Event("pageshow"));
  assert.equal(resumed, 1);
  for (const event of ["online", "pageshow", "focus"]) {
    now += 501;
    browser.dispatchEvent(new Event(event));
  }
  assert.equal(resumed, 4);
  stop();
  now += 501;
  page.dispatchEvent(new Event("visibilitychange"));
  browser.dispatchEvent(new Event("online"));
  assert.equal(resumed, 4);
});

test("network handoff wakes a visible hub without iframe focus churn", () => {
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const connection = new EventTarget();
  const browser = Object.assign(new EventTarget(), { navigator: { connection } });
  let resumed = 0;
  const stop = subscribePageResume(() => resumed++, page, browser, false);
  browser.dispatchEvent(new Event("focus"));
  assert.equal(resumed, 0);
  connection.dispatchEvent(new Event("change"));
  assert.equal(resumed, 1);
  stop();
});
