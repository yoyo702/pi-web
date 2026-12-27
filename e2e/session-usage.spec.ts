import { expect, test } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";
import type { SessionUsageDetails } from "../lib/session-usage";

const usage: SessionUsageDetails = {
  trend:[500,47500], models:[{name:"example",requests:2,tokens:48000,cost:0.25}],
  leafId: "tip",
  context: { tokens: 47500, contextWindow: 200000, source: "usage", windowSource: "recorded", model: { provider: "test", modelId: "test-model" } },
  lastRequest: { input: 2000, output: 500, cacheRead: 45000, cacheWrite: 0, cacheHitPercent: 95.74, requestMs: 10000, outputPerSecond: 50, provider: "test", model: "test-model", status: "stop" },
  lastTurn: { requests: 3, measuredRequests: 3, input: 5000, output: 1000, cacheRead: 120000, cacheWrite: 0, requestMs: 25000 },
  compaction: { tokensBefore: 150000, estimatedTokensAfter: 25000 },
};

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
});

test("session info lazily shows branch capacity, request metrics and compaction on desktop and mobile", async ({ page }, testInfo) => {
  const reads: URL[] = [];
  await page.route(`**/api/sessions/${session.id}/usage?*`, (route) => {
    reads.push(new URL(route.request().url()));
    return route.fulfill({ json: usage });
  });
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  expect(reads).toHaveLength(0);
  const beforePosts = agentPosts.length;
  await page.getByRole("button", { name: "Session info" }).click();
  const panel = page.getByRole("region", { name: "Context usage details" });
  await expect(panel).toContainText("23.8% used", { timeout: 15_000 });
  await panel.getByText(/Branch usage/).click();
  await expect(panel.getByText(/example · 2 requests/)).toContainText("$0.2500");
  await panel.getByText(/Branch usage/).click();
  await expect(panel).toContainText("152,500 tokens remaining");
  await expect(panel.getByRole("meter")).toHaveAttribute("aria-valuenow", "23.75");
  await expect(panel.getByRole("region", { name: "Latest model request" })).toContainText("50.0 tok/s");
  await expect(panel.getByRole("region", { name: "Latest user turn" })).toContainText("3 model requests");
  await expect(panel.getByRole("region", { name: "Latest compaction" })).toContainText("25,000");
  expect(reads[0].searchParams.get("leafId")).toBe("tip");
  expect(agentPosts).toHaveLength(beforePosts);
  const bounds = await panel.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("context-usage.png") });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await page.screenshot({ path: testInfo.outputPath("context-usage-dark.png") });
  await page.getByRole("button", { name: "Session info" }).click();
  await expect(panel).toBeHidden();
});

test("switching branches cancels a delayed usage read and shows the chosen branch", async ({ page }) => {
  const messageEntry = (id: string, parentId: string | null, role: string, text: string) => ({ id, parentId, type: "message", timestamp: "2026-11-29T00:00:00Z", message: { role, content: [{ type: "text", text }] } });
  const tree = [{ entry: messageEntry("user-1", null, "user", "Start the task"), children: [
    { entry: messageEntry("branch-a", "user-1", "assistant", "Branch A reply"), children: [] },
    { entry: messageEntry("tip", "user-1", "assistant", "Working on it"), children: [] },
  ] }];
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let pending = false;
  const reads: string[] = [];
  await page.route(`**/api/sessions/${session.id}/usage?*`, async (route) => {
    const leaf = new URL(route.request().url()).searchParams.get("leafId")!;
    reads.push(leaf);
    if (leaf === "tip") { pending = true; await gate; }
    await route.fulfill({ json: { ...usage, leafId: leaf, context: { ...usage.context, tokens: leaf === "branch-a" ? 10000 : 47500 } } }).catch(() => {});
  });
  try {
    await mockRunningSession(page, undefined, { busy: false, tree });
    await page.getByRole("button", { name: "Session info" }).click();
    await expect.poll(() => pending).toBe(true);
    await page.getByRole("button", { name: "Branches", exact: true }).click();
    await page.getByText("Branch A reply", { exact: true }).click();
    await page.getByRole("button", { name: "Session info" }).click();
    const panel = page.getByRole("region", { name: "Context usage details" });
    await expect(panel).toContainText("5.0% used");
    release();
    await expect(panel).not.toContainText("23.8% used");
    expect(reads).toContain("branch-a");
  } finally { release(); }
});

test("legacy timing and unavailable capacity remain unknown, and a failed read can be retried", async ({ page }) => {
  let fail = true;
  await page.route(`**/api/sessions/${session.id}/usage?*`, (route) => {
    if (fail) return route.fulfill({ status: 503, json: { error: "Saved usage unavailable" } });
    return route.fulfill({ json: { ...usage,
      context: { ...usage.context, contextWindow: null, windowSource: null, source: "estimate" },
      lastRequest: { ...usage.lastRequest, requestMs: null, outputPerSecond: null },
      lastTurn: { ...usage.lastTurn, requestMs: null },
      compaction: { ...usage.compaction, estimatedTokensAfter: null },
    } });
  });
  await mockRunningSession(page, undefined, { busy: false });
  await page.getByRole("button", { name: "Session info" }).click();
  const panel = page.getByRole("region", { name: "Context usage details" });
  await expect(panel.getByRole("alert")).toContainText("Saved usage unavailable");
  fail = false;
  await panel.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(panel).toContainText("Capacity unknown");
  await expect(panel.getByRole("meter")).toHaveCount(0);
  await expect(panel.getByRole("region", { name: "Latest model request" }).getByText("Unknown", { exact: true })).toHaveCount(2);
  await expect(panel.getByRole("region", { name: "Latest compaction" })).toContainText("Unknown");
});


test("live context explains the same estimate and threshold as compaction and preserves its trigger", async ({ page }) => {
  await page.route(`**/api/sessions/${session.id}/usage?*`, (route) => route.fulfill({ json: {
    ...usage,
    context: { ...usage.context, tokens: 382265, contextWindow: 500000, source: "estimate", live: true, windowSource: "runtime", estimateReason: "model_changed", compactAtTokens: 325000, autoCompactionEnabled: true },
    compaction: { ...usage.compaction, trigger: { reason: "preflight", tokens: 382265, thresholdTokens: 325000, source: "estimate", model: "openai-codex/gpt-6.1-sol" } },
  } }));
  await mockRunningSession(page, undefined, { busy: false });
  await page.getByRole("button", { name: "Session info" }).click();
  const panel = page.getByRole("region", { name: "Context usage details" });
  await expect(panel).toContainText("Current branch · preflight reading");
  await expect(panel).toContainText("Model changed; waiting for a measurement from this model.");
  await expect(panel).toContainText("325,000 tokens (65%)");
  await expect(panel.getByRole("region", { name: "Latest compaction" })).toContainText("Before-send context check · 382,265 tokens (estimated) · limit 325,000");
});
