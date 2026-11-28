import { expect, test } from "./support/test";
import { mockRunningSession } from "./support/mock-running-session";
import type { MemoryDiagnostics, MemorySample } from "../lib/server-memory";

test("memory diagnostics show trends and cleanup, retry reads and copy a numeric report without submitting work", async ({ page, isMobile }, testInfo) => {
  // Safari 14 lacks these APIs. Exercise mounting, initial read, diagnostics,
  // refresh and cleanup without relying on a modern Chromium implementation.
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript(() => {
    for (const key of ["any", "timeout"]) Object.defineProperty(AbortSignal, key, { configurable: true, value: undefined });
    Object.defineProperty(AbortSignal.prototype, "throwIfAborted", { configurable: true, value: undefined });
  });
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  const point: MemorySample = { at: Date.now() - 60000, heapUsedMB: 7000, heapLimitMB: 8384, rssMB: 8100, externalMB: 20, arrayBuffersMB: 10,
    oldSpaceMB: 6500, largeObjectSpaceMB: 400, codeMB: 30, bytecodeMB: 10, sourceMB: 9, nativeContexts: 60, detachedContexts: 0,
    piSessions: 1, runningPiSessions: 1, pendingQuestionSessions: 0, queuedMessages: 0, piSubscribers: 1,
    runningSubscribers: 1, sessionEventSubscribers: 1, workspaceSubscribers: 1, authenticatedConnections: 2,
    readCacheEntries: 0, readCacheMB: 0, sessionDirectoryEntries: 4, sessionPathEntries: 10, modelCacheEntries: 2,
    loadedModules: 1200, loadedNextBuildModules: 100 };
  const report: MemoryDiagnostics = { version: 1, pid: 123, nodeVersion: "v22.0.0", mode: "development", uptimeSeconds: 7200,
    startedAt: point.at, intervalMs: 30000, maxSamples: 240, cleanupHistoryMode: "complete", current: { ...point, at: point.at + 60000, heapUsedMB: 7200 },
    summary: { samples: 3, windowMs: 60000, heapGrowthMB: 200, rssGrowthMB: 0, postGcGrowthMB: 100 },
    samples: [point, { ...point, at: point.at + 30000, heapUsedMB: 7100 }, { ...point, at: point.at + 60000, heapUsedMB: 7200 }],
    reclaims: [{ at: point.at + 50000, beforeHeapUsedMB: 7300, afterHeapUsedMB: 7100, releasedIdleSessions: 0, releasedCacheEntries: 1, collected: true }] };
  let reads = 0, fail = true, posts = 0;
  let healthy = false;
  const memory = () => ({ heapUsedMB: healthy ? 3000 : 7200, heapLimitMB: 8384, acceptingNewWork: true, sampledAt: Date.now(), pressure: healthy ? "normal" : "high" });
  await page.route("**/api/agent/running/events", (route) => route.fulfill({ headers: { "Content-Type": "text/event-stream" }, body: [
    { type: "running", runningSessionIds: [] }, { type: "server_memory", memory: memory() }, { type: "server_code", changed: [] },
  ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") }));
  await page.route("**/api/server-memory?diagnostics=1", async (route) => {
    reads++; if (route.request().method() !== "GET") posts++;
    if (fail) return route.fulfill({ status: 503, json: { error: "Diagnostic read unavailable" } });
    return route.fulfill({ json: { diagnostics: report } });
  });
  await page.route("**/api/server-memory", (route) => route.fulfill({ json: { memory: memory() } }));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { (window as unknown as { copiedDiagnostics: string }).copiedDiagnostics = text; } } });
  });
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  const banner = page.getByRole("alert", { name: "Server memory pressure", exact: true });
  await banner.getByRole("button", { name: "Memory diagnostics", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Server memory diagnostics", exact: true });
  await expect(panel.getByRole("alert")).toHaveText("Diagnostic read unavailable");
  fail = false;
  await panel.getByRole("button", { name: "Refresh diagnostics", exact: true }).click();
  await expect(panel).toContainText("Post-GC baseline change +100 MiB");
  await expect(panel).toContainText("Subscribers: Pi 1, running 1, background 1, workspace 1");
  await expect(panel.getByRole("img", { name: "Heap and RSS memory trend" })).toBeVisible();
  await expect(panel.getByRole("table")).toContainText("7,300 MiB → 7,100 MiB");
  await panel.getByRole("button", { name: "Copy diagnostics", exact: true }).click();
  const copied = await page.evaluate(() => (window as unknown as { copiedDiagnostics: string }).copiedDiagnostics);
  expect(JSON.parse(copied)).toEqual(report);
  expect(reads).toBe(2); expect(posts).toBe(0);
  expect(agentPosts.filter((entry) => entry.type === "prompt")).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath("memory-diagnostics.png") });
  await panel.getByRole("button", { name: "Close diagnostics", exact: true }).click();
  await expect(panel).toBeHidden();
  healthy = true;
  await banner.getByRole("button", { name: "Refresh status", exact: true }).click();
  await expect(banner).toBeHidden();
  if (isMobile) {
    await page.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Agents", exact: true }).click();
    await page.getByRole("button", { name: "TianForge app menu" }).click();
    await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  } else await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: "Status & indicators", exact: true }).click();
  await settings.getByRole("button", { name: "Memory diagnostics", exact: true }).click();
  await expect(panel).toContainText("Memory trend");
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(settings).toBeVisible();
  expect(pageErrors).toEqual([]);
});
