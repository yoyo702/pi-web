import { expect, test } from "./support/test";
import { mockRunningSession } from "./support/mock-running-session";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/message-search?*", (route) => route.fulfill({ json: { results: [], truncated: false } }));
  await page.route("**/api/file-index?*", (route) => route.fulfill({ json: { entries: [], matches: [] } }));
});

test("search opens the requested settings section and restores the default on the next visit", async ({ page }, testInfo) => {
  await mockRunningSession(page, undefined, { busy: false });
  await page.screenshot({ path: testInfo.outputPath("composer.png") });
  await page.keyboard.press("ControlOrMeta+k");
  const search = page.getByRole("combobox", { name: "Quick switcher search" });
  await search.fill("settings status");
  const result = page.getByRole("option").filter({ hasText: "Status & indicators" });
  await expect(result).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath("search.png") });
  await search.press("Enter");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(settings.getByRole("heading", { name: "Status & indicators" })).toBeVisible();
  await settings.getByRole("button", { name: "Close settings" }).click();
  await page.keyboard.press("ControlOrMeta+,");
  await expect(settings.getByRole("heading", { name: "Appearance" })).toBeVisible();
});

test("terminal command opens launch options without starting a process", async ({ page }) => {
  let starts = 0;
  await page.route("**/api/terminals", (route) => {
    if (route.request().method() === "POST") starts++;
    return route.fulfill({ json: { terminals: [] } });
  });
  await mockRunningSession(page, undefined, { busy: false });
  await page.keyboard.press("ControlOrMeta+k");
  const search = page.getByRole("combobox", { name: "Quick switcher search" });
  await search.fill("新建 终端");
  await expect(page.getByRole("option").filter({ hasText: "New terminal" })).toHaveCount(1);
  await search.press("Enter");
  await expect(page.getByRole("dialog", { name: "New terminal" })).toBeVisible();
  expect(starts).toBe(0);
});

test("project actions stay unavailable without an open project while global settings remain searchable", async ({ page }) => {
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [], runningSessionIds: [] } }));
  await page.goto("/");
  await expect(page.getByRole("searchbox", { name: "Search Pi sessions" })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  const search = page.getByRole("combobox", { name: "Quick switcher search" });
  await search.fill("new terminal");
  // Layout commands may match the words; none of them opens a terminal.
  await expect(page.getByRole("option", { name: /terminal/i })).toHaveCount(0);
  await search.fill("settings skills");
  await expect(page.getByRole("option", { name: /skills/i })).toHaveCount(0);
  await search.fill("settings models");
  await expect(page.getByRole("option").filter({ hasText: "Models" })).toHaveCount(1);
});

test("theme command applies the dark theme without opening settings", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("pi-theme", "light"));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mockRunningSession(page, undefined, { busy: false });
  await page.keyboard.press("ControlOrMeta+k");
  const search = page.getByRole("combobox", { name: "Quick switcher search" });
  await search.fill("toggle theme");
  await search.press("Enter");
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath("composer-dark.png") });
  await page.keyboard.press("ControlOrMeta+k");
  await search.fill("settings models");
  await expect(page.getByRole("option").filter({ hasText: "Models" })).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath("search-dark.png") });
});

test("Fork and Compact stay inline on desktop and collapse into More on mobile", async ({ page, isMobile }, testInfo) => {
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  const fork = page.getByRole("button", { name: "Fork from current conversation" });
  const compact = page.getByRole("button", { name: "Compact context", exact: true });
  if (isMobile) {
    await expect(fork).toBeHidden();
    await expect(compact).toBeHidden();
    await page.getByRole("button", { name: "More controls", exact: true }).click();
  }
  await expect(fork).toBeVisible();
  await expect(compact).toBeVisible();
  const layout = await fork.evaluate((button) => {
    const label = button.querySelector("span")!.getBoundingClientRect();
    const icon = button.querySelector("svg")!.getBoundingClientRect();
    return { display: getComputedStyle(button).display, offset: Math.abs(label.y + label.height / 2 - icon.y - icon.height / 2) };
  });
  expect(layout.display).toBe("flex");
  expect(layout.offset).toBeLessThan(1);
  await page.screenshot({ path: testInfo.outputPath("responsive-actions.png") });
  await compact.click();
  await expect.poll(() => agentPosts.some((body) => body.type === "compact")).toBe(true);
  await mockRunningSession(page, undefined, { busy: false, compacting: true });
  await expect(page.getByRole("button", { name: "Stop compaction", exact: true })).toBeVisible();
});

for (const busy of [false, true]) {
  test(`portrait compaction keeps the toolbar usable ${busy ? "during a turn" : "on its own"}`, async ({ page, isMobile }, info) => {
    test.skip(!isMobile, "portrait");
    const { agentPosts } = await mockRunningSession(page, undefined, { busy, compacting: true });
    const toolbar = page.locator(".composer-toolbar:visible").first();
    const stop = page.getByRole("button", { name: "Stop compaction", exact: true });
    const input = page.locator(".composer-row textarea:visible").first();
    await expect(stop).toBeVisible();
    await expect(toolbar.getByRole("button", { name: "Stop", exact: true })).toHaveCount(busy ? 1 : 0);
    for (const width of [390, 320, 360, 412]) {
      await page.setViewportSize({ width, height: 740 });
      await page.locator(".composer-box:visible").first().screenshot({ path: info.outputPath(`compact-${width}.png`), scale: "css" });
      await expect(stop).toBeInViewport();
      expect(await input.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
      await expect(toolbar.locator(".composer-model > span > span")).toBeInViewport();
      expect(await toolbar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      expect(await toolbar.evaluate(el => el.clientHeight)).toBeLessThanOrEqual(60);
    }
    await input.fill("Keep this draft while cancelling compaction.");
    await stop.click();
    await expect.poll(() => agentPosts.some(body => body.type === "abort_compaction")).toBe(true);
    await expect(input).toHaveValue("Keep this draft while cancelling compaction.");
    expect(agentPosts.some(body => body.type === "abort")).toBe(false);
  });
}
