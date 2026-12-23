import { expect, test } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";

test("mobile resume shares archive lists and keeps cached messages visible during slow history sync", async ({ page, isMobile }) => {
  test.skip(!isMobile);
  let observedLimit = "";
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false, detailRespond(url) {
    observedLimit = url.searchParams.get("limit") ?? "";
    return null;
  } });
  expect(observedLimit).toBe("12");
  let batches = 0;
  await page.route("**/api/archive/snapshot", route => {
    batches++;
    return route.fulfill({ json: {} });
  });
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect.poll(() => batches).toBe(1);
  await expect.poll(() => page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("pi-web-session-cache");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      if (!db.objectStoreNames.contains("snapshots")) return false;
      return await new Promise<boolean>(resolve => {
        const read = db.transaction("snapshots").objectStore("snapshots").get(id);
        read.onsuccess = () => resolve(Boolean(read.result));
      });
    } finally { db.close(); }
  }, session.id)).toBe(true);
  // Close the old page and its SSE reconnect loop before delaying new reads.
  const url = page.url();
  await page.goto("about:blank");
  const bytes = 153247;
  let finished = false;
  await page.route(`**/api/sessions/${session.id}?*`, async route => {
    // Simulate the reported 37 KB/s link while a full history is in flight.
    await new Promise(resolve => setTimeout(resolve, Math.round(bytes / 37)));
    finished = true;
    await route.fulfill({ status: 503, json: {} });
  });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const message = page.getByText("Working on it", { exact: true });
  await expect(message).toBeVisible();
  expect(finished).toBe(false);
  await expect(page.getByRole("alert").filter({ hasText: "HTTP 503" })).toBeVisible({timeout: 10000});
  await expect(message).toBeVisible();
  await expect(page.getByRole("button", { name: "Refresh session" })).toBeVisible();
  expect(agentPosts.some(post => post.type === "prompt")).toBe(false);
});
