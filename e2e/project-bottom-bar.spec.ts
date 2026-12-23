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

test("a rapid switch restores the last project without another session scan or Git sweep", async ({ page, isMobile }) => {
  test.skip(isMobile, "The bottom bar is hidden on phones");
  const sessions = roots.map((cwd, i) => ({
    id: "bottom-" + i, cwd, projectRoot: cwd, path: cwd + "/session.jsonl", firstMessage: labels[i],
    created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:01:00.000Z", messageCount: 1,
  }));
  await page.addInitScript(({ sessions, labels }) => {
    const workspaces = sessions.map(({ cwd, id }, i) => ({
      id: cwd, cwd, projectRoot: cwd, label: labels[i], sessionId: id, lastActive: 1,
    }));
    localStorage.setItem("pi-web:project-workspaces:v1", JSON.stringify({ activeId: workspaces[0].id, workspaces }));
    localStorage.setItem("pi-web:bottom-bar:v1", JSON.stringify(workspaces));
  }, { sessions, labels });
  let switching = false;
  const validations: string[] = [];
  let scans = 0;
  let gitRefreshes = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/cwd/validate", async route => {
    const { cwd } = route.request().postDataJSON();
    if (switching) {
      validations.push(cwd);
      if (cwd === roots[1]) await held;
    }
    await route.fulfill({ json: { success: true, cwd } });
  });
  await page.route("**/api/git/overview?*", route => {
    gitRefreshes++;
    return route.fulfill({ json: { repositories: [] } });
  });
  await page.route("**/api/worktrees?*", route => route.fulfill({ json: {
    projectRoot: new URL(route.request().url()).searchParams.get("cwd"), worktrees: [],
  } }));
  await page.route("**/api/sessions", route => {
    if (switching) { scans++; return route.abort(); }
    return route.fulfill({ json: { sessions } });
  });
  await page.route("**/api/sessions/bottom-*/state", route => route.fulfill({ json: { running: false } }));
  await page.route("**/api/sessions/bottom-*?*", route => {
    const session = sessions.find(s => new URL(route.request().url()).pathname.endsWith("/" + s.id))!;
    return route.fulfill({ json: {
      sessionId: session.id, info: session, filePath: session.path, tree: [], leafId: "one",
      context: { entryIds: ["one"], messages: [{ role: "user", content: "History " + session.id, timestamp: 1 }] },
    } });
  });
  await page.goto("/");
  await expect(page.getByText("History bottom-0", { exact: true })).toBeVisible();
  await expect.poll(() => gitRefreshes).toBeGreaterThan(0);
  // Let the initial sweeps finish so only requests caused by the switch are counted (the 20 s refresh tick is far outside this test's window).
  let settled = -1;
  await expect.poll(async () => { const stable = gitRefreshes === settled; settled = gitRefreshes; await page.waitForTimeout(400); return stable; }).toBe(true);
  const baseline = gitRefreshes;
  switching = true;
  const tabs = page.locator(".project-bottom-select");
  try {
    await tabs.nth(1).click();
    await expect.poll(() => validations).toContain(roots[1]);
    await tabs.nth(2).click();
    await expect(page.getByText("History bottom-2", { exact: true })).toBeVisible();
  } finally { release(); }
  await expect(page).toHaveURL(/session=bottom-2$/);
  await expect(tabs.nth(2)).toHaveAttribute("aria-current", "page");
  expect(validations).toEqual([roots[1], roots[2]]);
  expect(scans).toBe(0);
  expect(gitRefreshes).toBe(baseline);
});
