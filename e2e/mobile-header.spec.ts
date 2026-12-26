import { expect, test } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";

for (const width of [320, 412]) test(`mobile header keeps projects, tabs and session actions reachable at ${width}px`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 850 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const label = "A very long project name that must leave room for workspace controls";
  await page.addInitScript(({ cwd, label }) => {
    sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1");
    localStorage.setItem("pi-theme", "light");
    localStorage.setItem("pi-web:project-workspaces:v1", JSON.stringify({ activeId: cwd, workspaces: [{ id: cwd, projectRoot: cwd, cwd, label, sessionId: null, lastActive: 1 }] }));
    localStorage.setItem(`pi-web:workspace-tabs:${encodeURIComponent(cwd)}`, JSON.stringify({ tabs: [{ id: "codex-chat:new-layout", kind: "codex-chat", label: "New Codex", cwd, newChat: true }], activeId: "pi" }));
  }, { cwd: session.cwd, label });
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/codex/models?*", (route) => route.fulfill({ json: { result: { data: [] } } }));
  await page.route("**/api/agent/running/events", (route) => route.fulfill({ headers: { "Content-Type": "text/event-stream" }, body: `data: ${JSON.stringify({ type: "server_code", changed: ["server/layout-fixture.cjs"] })}\n\n` }));
  const tree = [{ entry: { id: "user-1", parentId: null, type: "message", message: { role: "user", content: "Start the task" } }, children: [
    { entry: { id: "tip", parentId: "user-1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Working on it" }] } }, children: [] },
  ] }];
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false, tree });
  const header = page.getByRole("banner", { name: "Mobile workspace header" });
  await expect(header).toBeVisible();
  const nav = page.getByRole("navigation", { name: "Mobile navigation" });
  await expect(nav).toHaveText("");
  for (const name of ["Workspace", "Agents", "Files", "Git"]) {
    const item = nav.getByRole("button", { name, exact: true });
    await expect(item.locator("svg")).toBeVisible();
    expect((await item.boundingBox())!.height).toBe(44);
  }
  const notice = page.getByTestId("server-restart-notice");
  await expect(notice).toBeVisible();
  const headerBox = (await header.boundingBox())!;
  const noticeBox = (await notice.boundingBox())!;
  expect(headerBox.y).toBeGreaterThanOrEqual(noticeBox.y + noticeBox.height);
  const tabs = page.getByRole("tablist", { name: "Workspace tabs" });
  await expect(tabs).toBeVisible();
  expect((await tabs.boundingBox())!.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height - 1);
  const controls = header.getByRole("button");
  await expect(controls).toHaveCount(4);
  let previousRight = 0;
  for (const control of await controls.all()) {
    const box = (await control.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.x).toBeGreaterThanOrEqual(previousRight);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    previousRight = box.x + box.width;
    await control.click({ trial: true });
  }
  await page.getByRole("button", { name: "Branches", exact: true }).click();
  await expect(page.getByRole("button", { name: "Branches", exact: true })).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("button", { name: "Branches", exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath("mobile-header.png") });
  await page.keyboard.press("ControlOrMeta+k");
  const search = page.getByRole("combobox", { name: "Quick switcher search" });
  await search.fill("toggle theme");
  await search.press("Enter");
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.screenshot({ path: testInfo.outputPath("mobile-header-dark.png") });
  await header.getByRole("button", { name: "Switch project" }).click();
  const menu = page.getByRole("menu", { name: "Project workspaces" });
  await expect(menu).toBeVisible();
  const menuBox = (await menu.boundingBox())!;
  expect(menuBox.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height - 1);
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(width);
  await menu.getByRole("menuitem").filter({ hasText: label }).click();
  await expect(menu).toBeHidden();
  await header.getByRole("button", { name: "Workspace activity", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Workspace activity" })).toBeVisible();
  await page.getByRole("button", { name: "Close workspace activity" }).click();
  await header.getByRole("button", { name: "Show sidebar" }).click();
  await expect(page.getByRole("button", { name: "Switch project" })).toHaveCount(0);
  // Opening and closing the drawer must not shift the conversation vertically.
  expect((await tabs.boundingBox())!.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height - 1);
  await page.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Workspace", exact: true }).click();
  await header.getByRole("button", { name: "Show file panel" }).click();
  const panel = page.locator(".right-panel-container");
  await expect(panel).toBeVisible();
  const panelBox = (await panel.boundingBox())!;
  expect(panelBox).toMatchObject({ x: 0, y: 0, width });
  await page.getByRole("button", { name: "Back to workspace" }).click();
  const newTab = tabs.getByRole("tab", { name: "New Codex", exact: true });
  await newTab.click();
  await expect(newTab).toHaveAttribute("aria-selected", "true");
  await tabs.getByRole("tab", { name: "TianForge pi", exact: true }).click();
  await expect(page.getByText("Working on it", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1024, height: 850 });
  await expect(header).toBeHidden();
  await expect(page.getByRole("button", { name: "Show file panel", exact: true })).toBeVisible();
  expect(agentPosts.filter((body) => body.type === "prompt")).toHaveLength(0);
});

test("mobile installation help leaves the composer usable and drawer modules have their own space", async ({ page, isMobile }) => {
  test.skip(!isMobile, "phone layout");
  await page.setViewportSize({ width: 320, height: 640 });
  await mockRunningSession(page, undefined, { busy: false });
  const tip = page.getByRole("complementary", { name: "Install TianForge on this phone" });
  const input = page.getByPlaceholder("Message… Type / for commands, @ for files");
  await tip.getByRole("button", { name: "Install TianForge", exact: true }).tap();
  await expect(tip.locator("p")).toBeVisible();
  await input.tap();
  await input.fill("preserve this draft");
  await page.getByRole("button", { name: "Send", exact: true }).tap({ trial: true });
  await tip.getByRole("button", { name: "Dismiss install tip" }).tap();
  await page.getByRole("button", { name: "Show sidebar", exact: true }).tap();
  const modules = page.getByRole("navigation", { name: "Sidebar modules" });
  const search = page.getByRole("searchbox", { name: "Search Pi sessions" });
  await expect(search).toBeVisible();
  const files = page.getByRole("button", { name: "Refresh explorer" });
  await expect(files).not.toBeVisible();
  await modules.getByRole("button", { name: "Files" }).tap();
  await expect(files).toBeVisible();
  await expect(search).not.toBeVisible();
  await modules.getByRole("button", { name: "Pi", exact: true }).tap();
  await expect(search).toBeVisible();
  await page.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Workspace" }).tap();
  await expect(input).toHaveValue("preserve this draft");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});
