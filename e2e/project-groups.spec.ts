import { expect, test } from "./support/test";
import { randomUUID } from "node:crypto";
import type { ProjectGroup } from "../lib/project-groups";

test.use({ mockProjectGroups: false });
test("organizes project rail and mobile switcher with persistent collapsible groups", async ({ page, request, isMobile }, testInfo) => {
  const token = randomUUID().slice(0, 8);
  const roots = ["alpha", "beta", "gamma"].map((name) => `/tmp/pi-web-project-groups-${token}/${name}`);
  const groupName = `Work ${token}`;
  const renamed = `Client ${token}`;
  const otherName = `AAA ${token}`;
  const created = new Set<string>();
  const groups = async () => (await (await request.get("/api/project-groups")).json()).groups as ProjectGroup[];
  try {
    await groups(); // Warm the dev route before measuring interactive save deadlines.
    await page.addInitScript(({ roots }) => {
      sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1");
      if (!localStorage.getItem("pi-web:project-workspaces:v1")) localStorage.setItem("pi-web:project-workspaces:v1", JSON.stringify({ activeId: roots[0], workspaces: roots.map((path, index) => ({ id: path, projectRoot: path, cwd: path, label: ["Alpha", "Beta", "Gamma"][index], sessionId: null, lastActive: 3 - index })) }));
      if (!localStorage.getItem("pi-web:recent-projects:v1")) localStorage.setItem("pi-web:recent-projects:v1", JSON.stringify([...roots.slice(0, 2).map((path, index) => ({ path, label: ["Alpha", "Beta"][index], lastOpened: 3 - index })), { path: roots[0].replace(/alpha$/, "Former"), label: "Former", lastOpened: 1 }]));
    }, { roots });
    await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [] } }));
    await page.route("**/api/agent/running/events", (route) => route.fulfill({ headers: { "Content-Type": "text/event-stream" }, body: 'data: {"type":"running","runningSessionIds":[]}\n\n' }));
    await page.route("**/api/cwd/validate", (route) => route.fulfill({ json: { success: true, cwd: route.request().postDataJSON().cwd } }));
    await page.route("**/api/git/overview?*", (route) => route.fulfill({ json: { repositories: [] } }));
    await page.route("**/api/worktrees?*", (route) => route.fulfill({ json: { projectRoot: new URL(route.request().url()).searchParams.get("cwd"), isGit: false, isTopLevel: true, worktrees: [] } }));
    await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
    await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
    const host = () => page.locator(isMobile ? ".project-mobile-menu" : ".project-rail");
    const openList = async () => {
      if (isMobile) {
        const trigger = page.getByRole("button", { name: "Switch project", exact: true });
        if (await trigger.getAttribute("aria-expanded") !== "true") await trigger.click();
      }
    };
    await page.goto("/");
    await openList();
    const toolbar = host().getByRole("toolbar", { name: "Project actions", exact: true });
    await expect(toolbar.getByRole("button")).toHaveCount(3);
    const buttons = await toolbar.getByRole("button").all();
    expect(buttons.length).toBe(3);
    const boxes = await Promise.all(buttons.map((button) => button.boundingBox()));
    expect(new Set(boxes.map((box) => Math.round(box!.y))).size).toBe(1);
    await toolbar.getByRole("button", { name: "Recent projects", exact: true }).click();
    const recent = page.getByRole("dialog", { name: "Recent projects", exact: true });
    await recent.getByRole("searchbox", { name: "Search recent projects", exact: true }).fill("Former");
    await recent.getByRole("button", { name: /^Former / }).click();
    await expect(recent).toBeHidden();
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("pi-web:project-workspaces:v1")!).workspaces.length)).toBe(4);
    await openList();
    await host().getByRole("button", { name: "Close Former", exact: true }).click();
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("pi-web:project-workspaces:v1")!).workspaces.length)).toBe(3);
    await toolbar.getByRole("button", { name: "Recent projects", exact: true }).click();
    await recent.getByRole("searchbox", { name: "Search recent projects", exact: true }).fill("Beta");
    await recent.getByRole("button", { name: /^Beta / }).click();
    await expect(recent).toBeHidden();
    await openList();
    await host().getByRole("button", { name: "New project group", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "New project group", exact: true });
    await editor.getByRole("textbox", { name: "Project group name", exact: true }).fill(groupName);
    await editor.getByRole("checkbox", { name: "Alpha", exact: true }).check();
    await editor.getByRole("checkbox", { name: "Beta", exact: true }).check();
    await editor.getByRole("button", { name: "Save group", exact: true }).click();
    await expect(editor).toBeHidden({ timeout: 15000 });
    const group = (await groups()).find((item) => item.name === groupName)!;
    created.add(group.id);
    expect(group.projectRoots).toEqual([roots[0], roots[1]]);
    if (!isMobile) {
      const layout = page.getByRole("combobox", {name: "Workspace layout"}).first();
      await layout.selectOption("focus");
      await layout.selectOption("browse");
      await expect(host().getByRole("button",{name:"Collapse project group "+groupName,exact:true})).toBeVisible();
      expect((await groups()).find(item=>item.id===group.id)?.projectRoots).toEqual([roots[0],roots[1]]);
    }
    const added = await request.patch("/api/project-groups", { data: { action: "save", name: otherName, projectRoots: [] } });
    expect(added.ok()).toBeTruthy();
    const other = (await added.json()).groups.find((item: ProjectGroup) => item.name === otherName) as ProjectGroup;
    created.add(other.id);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await openList();
    await expect(host().getByRole("button", { name: `Collapse project group ${otherName}`, exact: true })).toBeVisible();
    if (isMobile) {
      await host().getByRole("button", { name: `Edit project group ${groupName}`, exact: true }).click();
      const moveEditor = page.getByRole("dialog", { name: "Edit project group", exact: true });
      await moveEditor.getByRole("button", { name: "Move group up", exact: true }).click();
      await expect(moveEditor).toContainText("Position 1 of 2");
      await moveEditor.getByRole("button", { name: "Cancel", exact: true }).click();
      await openList();
    } else {
      const heading = (name: string) => host().locator(".project-group-heading").filter({ has: page.getByRole("button", { name: `Collapse project group ${name}`, exact: true }) });
      await heading(groupName).dragTo(heading(otherName), { targetPosition: { x: 14, y: 3 } });
    }
    const groupOrder = async () => (await host().locator(".project-group-name").allTextContents()).filter((name) => name === groupName || name === otherName);
    await expect.poll(groupOrder).toEqual([groupName, otherName]);
    await page.reload();
    await openList();
    await expect.poll(groupOrder).toEqual([groupName, otherName]);
    expect((await groups()).find((item) => item.id === group.id)!.projectRoots).toEqual([roots[0], roots[1]]);
    await host().getByRole("button", { name: "New project group", exact: true }).click();
    const draft = page.getByRole("dialog", { name: "New project group", exact: true });
    await draft.getByRole("textbox", { name: "Project group name", exact: true }).fill("New destination");
    const alphaChoice = draft.getByRole("checkbox", { name: "Alpha", exact: true });
    const gammaChoice = draft.getByRole("checkbox", { name: "Gamma", exact: true });
    await expect(alphaChoice).toHaveAccessibleDescription(`Current group: ${groupName}`);
    await expect(gammaChoice).toHaveAccessibleDescription("Current group: Ungrouped");
    await alphaChoice.check();
    await expect(alphaChoice).toHaveAccessibleDescription(`Current group: ${groupName} Will move to New destination on save`);
    await alphaChoice.uncheck();
    await expect(alphaChoice).toHaveAccessibleDescription(`Current group: ${groupName}`);
    await draft.getByRole("button", { name: "Cancel", exact: true }).click();
    expect((await groups()).find((item) => item.id === group.id)!.projectRoots).toEqual([roots[0], roots[1]]);
    await openList();
    await openList();
    await host().getByRole("button", { name: `Collapse project group ${groupName}`, exact: true }).click();
    const alphaRow = () => host().locator(isMobile ? ".project-mobile-row" : ".project-rail-tab").filter({ hasText: "Alpha" });
    await expect(alphaRow()).toHaveCount(0);
    await page.reload();
    await openList();
    await expect(host().getByRole("button", { name: `Expand project group ${groupName}`, exact: true })).toBeVisible();
    await expect(alphaRow()).toHaveCount(0);
    // Searching can locate a project even while its whole group is collapsed.
    await page.keyboard.press("Control+Shift+P");
    const search = page.getByRole("dialog", { name: "Search projects", exact: true });
    await search.getByRole("textbox", { name: "Search projects", exact: true }).fill("Alpha");
    await search.getByRole("option", { name: /Alpha/ }).click();
    await expect(search).toBeHidden();
    await openList();
    await expect(alphaRow()).toBeVisible();
    await host().getByRole("button", { name: `Edit project group ${groupName}`, exact: true }).click();
    const edit = page.getByRole("dialog", { name: "Edit project group", exact: true });
    await expect(edit.getByRole("checkbox", { name: "Alpha", exact: true })).toHaveAccessibleDescription(`Current group: ${groupName}`);
    await edit.getByRole("textbox", { name: "Project group name", exact: true }).fill(renamed);
    await edit.getByRole("button", { name: "Save group", exact: true }).click();
    await expect(edit).toBeHidden();
    await openList();
    if (isMobile) await host().getByRole("button", { name: "Move Gamma to group", exact: true }).click();
    else await host().locator(".project-rail-tab").filter({ hasText: "Gamma" }).dragTo(host().getByRole("button", { name: `Collapse project group ${renamed}`, exact: true }));
    if (isMobile) {
      const picker = page.getByRole("dialog", { name: "Move Gamma to group", exact: true });
      await picker.getByRole("button", { name: renamed, exact: true }).click();
      await expect(picker).toBeHidden();
    }
    await expect.poll(async () => (await groups()).find((item) => item.id === group.id)!.projectRoots).toEqual([...roots]);
    await openList();
    await expect(host().getByRole("button", { name: `Collapse project group ${renamed}`, exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("project-groups.png") });
    await host().getByRole("button", { name: `Edit project group ${renamed}`, exact: true }).click();
    await edit.getByRole("button", { name: "Remove group", exact: true }).click();
    await edit.getByRole("button", { name: "Confirm remove group", exact: true }).click();
    await expect(edit).toBeHidden();
    await openList();
    await expect(alphaRow()).toBeVisible();
    expect((await groups()).some((item) => item.id === group.id)).toBe(false);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("pi-web:project-workspaces:v1")!).workspaces.length)).toBe(3);
  } finally {
    for (const group of await groups()) if (created.has(group.id) || group.name === groupName || group.name === renamed || group.name === otherName) await request.patch("/api/project-groups", { data: { action: "delete", id: group.id, revision: group.revision } });
  }
});
