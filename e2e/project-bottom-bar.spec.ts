import { expect, test } from "./support/test";

const roots = ["alpha", "beta", "gamma"].map((name) => `/tmp/pi-web-bottom-bar/${name}`);
const labels = ["Alpha", "Beta", "Gamma"];

test("keeps chosen projects in a bottom bar that switches, reorders and survives closing a project", async ({ page, isMobile }) => {
  test.skip(isMobile, "The bottom bar is hidden on phones");
  await page.addInitScript(({ roots, labels }) => {
    sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1");
    if (!localStorage.getItem("pi-web:project-workspaces:v1")) localStorage.setItem("pi-web:project-workspaces:v1", JSON.stringify({ activeId: roots[0], workspaces: roots.map((path, index) => ({ id: path, projectRoot: path, cwd: path, label: labels[index], sessionId: null, lastActive: index })) }));
  }, { roots, labels });
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [] } }));
  await page.route("**/api/agent/running/events", (route) => route.fulfill({ headers: { "Content-Type": "text/event-stream" }, body: 'data: {"type":"running","runningSessionIds":[]}\n\n' }));
  await page.route("**/api/cwd/validate", (route) => route.fulfill({ json: { success: true, cwd: route.request().postDataJSON().cwd } }));
  await page.route("**/api/git/overview?*", (route) => route.fulfill({ json: { repositories: [] } }));
  await page.route("**/api/worktrees?*", (route) => route.fulfill({ json: { projectRoot: new URL(route.request().url()).searchParams.get("cwd"), isGit: false, isTopLevel: true, worktrees: [] } }));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.goto("/");

  const bar = page.getByRole("navigation", { name: "Pinned projects", exact: true });
  await expect(bar).toHaveCount(0);

  // Add two projects from the rail's context menu; a project already in the bar offers removal instead.
  for (const label of ["Alpha", "Beta", "Gamma"]) {
    await page.locator(".project-rail-tab", { hasText: label }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Add to bottom bar" }).click();
  }
  await expect(bar.locator(".project-bottom-select")).toHaveCount(3);
  await page.locator(".project-rail-tab", { hasText: "Alpha" }).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Remove from bottom bar" })).toBeVisible();
  await page.keyboard.press("Escape");

  // Clicking a tab switches the project.
  await bar.locator(".project-bottom-select", { hasText: "Beta" }).click();
  await expect(bar.locator(".project-bottom-tab.is-active")).toContainText("Beta");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("pi-web:project-workspaces:v1")!).activeId)).toBe(roots[1]);

  // AltGr text input and shortcuts already handled by the editor stay local.
  expect(await page.evaluate(() => {
    const init = { bubbles: true, cancelable: true, ctrlKey: true, altKey: true, code: "Digit1" };
    const altGr = new KeyboardEvent("keydown", { ...init, key: "{", modifierAltGraph: true });
    const handled = new KeyboardEvent("keydown", init);
    handled.preventDefault();
    document.body.dispatchEvent(handled);
    return document.body.dispatchEvent(altGr);
  })).toBe(true);
  await expect(bar.locator(".project-bottom-tab.is-active")).toContainText("Beta");

  // Ctrl+Alt+digit picks by tab order.
  await page.keyboard.press("Control+Alt+3");
  await expect(bar.locator(".project-bottom-tab.is-active")).toContainText("Gamma");

  // Dragging reorders and persists.
  const tabs = bar.locator(".project-bottom-tab");
  await tabs.nth(2).dragTo(tabs.nth(0), { targetPosition: { x: 4, y: 10 } });
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("pi-web:bottom-bar:v1")!).map((entry: { label: string }) => entry.label))).toEqual(["Gamma", "Alpha", "Beta"]);

  // Closing the project in the rail keeps its tab; clicking it reopens the project.
  await page.getByRole("button", { name: "Close Beta", exact: true }).click({ force: true });
  await expect(page.locator(".project-rail-tab", { hasText: "Beta" })).toHaveCount(0);
  await expect(bar.locator(".project-bottom-select", { hasText: "Beta" })).toBeVisible();
  await bar.locator(".project-bottom-select", { hasText: "Beta" }).click();
  await expect(page.locator(".project-rail-tab", { hasText: "Beta" })).toBeVisible();

  // Removing: the × button and the tab's context menu.
  await bar.locator(".project-bottom-tab", { hasText: "Alpha" }).hover();
  await bar.getByRole("button", { name: "Remove Alpha from bottom bar" }).click();
  await bar.locator(".project-bottom-tab", { hasText: "Beta" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove from bottom bar" }).click();
  await expect(bar.locator(".project-bottom-select")).toHaveCount(1);
  await bar.locator(".project-bottom-tab", { hasText: "Gamma" }).click({ button: "middle" });
  await expect(bar).toHaveCount(0);
});
