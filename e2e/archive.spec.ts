import { expect, test, type Page } from "@playwright/test";

// Archiving is pi-web state (the server's archive.json). These tests mock the
// archive and session endpoints with in-memory state, so nothing is written.

type ArchivedProject = { path: string; cwd: string; label: string; archivedAt: number };

async function mockStatusStream(page: Page) {
  await page.route("**/api/agent/running/events", (route) => route.fulfill({
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
    body: [
      { type: "running", runningSessionIds: [] },
      { type: "terminals", terminals: [], limits: { running: 20, records: 100 } },
      { type: "codex_runtimes", runtimes: [] },
    ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
  }));
}

async function mockWorkspace(page: Page, projects: string[], archived: ArchivedProject[]) {
  const sessions = projects.map((name, index) => ({
    id: `session-${name}`, path: `/tmp/${name}/session.jsonl`, cwd: `/tmp/${name}`, projectRoot: `/tmp/${name}`,
    created: "2026-08-03T00:00:00.000Z", modified: `2026-08-03T00:0${index}:00.000Z`, messageCount: 1, firstMessage: `Work in ${name}`,
  }));
  await page.addInitScript((snapshot) => {
    if (!localStorage.getItem("pi-web:project-workspaces:v1")) localStorage.setItem("pi-web:project-workspaces:v1", JSON.stringify(snapshot));
  }, {
    activeId: `/tmp/${projects[0]}`,
    workspaces: projects.map((name, index) => ({ id: `/tmp/${name}`, projectRoot: `/tmp/${name}`, cwd: `/tmp/${name}`, label: name, sessionId: `session-${name}`, lastActive: projects.length - index })),
  });
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions, runningSessionIds: [] } }));
  await page.route("**/api/cwd/validate", (route) => {
    const body = route.request().postDataJSON() as { cwd?: string };
    return route.fulfill({ json: { success: true, cwd: body.cwd } });
  });
  await page.route("**/api/terminals?*", (route) => route.fulfill({ json: { cwd: new URL(route.request().url()).searchParams.get("cwd") ?? "", terminals: [], stats: null } }));
  await page.route("**/api/worktrees?*", (route) => route.fulfill({ json: { projectRoot: new URL(route.request().url()).searchParams.get("cwd"), isGit: false, isTopLevel: true, worktrees: [] } }));
  await page.route("**/api/git/status?*", (route) => route.fulfill({ json: { isGitRepository: false, files: [] } }));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await mockStatusStream(page);
  const requests: Array<Record<string, unknown>> = [];
  await page.route("**/api/archive/projects", (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON() as ArchivedProject & { archived: boolean };
      requests.push(body);
      const others = archived.filter((project) => project.path !== body.path);
      archived.splice(0, archived.length, ...(body.archived ? [{ path: body.path, cwd: body.cwd, label: body.label, archivedAt: Date.now() }, ...others] : others));
    }
    return route.fulfill({ json: { projects: archived } });
  });
  return requests;
}

test("archives a Pi session into the Archived filter and restores it", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "row actions appear on hover");
  const base = { path: "/tmp/pi-web-e2e/a.jsonl", cwd: "/tmp/pi-web-e2e", projectRoot: "/tmp/pi-web-e2e", created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 1 };
  const archivedIds = new Set<string>();
  const sessions = [
    { ...base, id: "keep-session", firstMessage: "Keep this one" },
    { ...base, id: "old-session", path: "/tmp/pi-web-e2e/b.jsonl", firstMessage: "Put this away" },
  ];
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: sessions.map((session) => archivedIds.has(session.id) ? { ...session, archived: true } : session), runningSessionIds: [] } }));
  await page.route("**/api/cwd/validate", (route) => route.fulfill({ json: { success: true, cwd: base.cwd } }));
  await page.route("**/api/archive/projects", (route) => route.fulfill({ json: { projects: [] } }));
  const patches: Array<Record<string, unknown>> = [];
  await page.route("**/api/sessions/old-session", (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    const body = route.request().postDataJSON() as { archived: boolean };
    patches.push(body);
    if (body.archived) archivedIds.add("old-session");
    else archivedIds.delete("old-session");
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("/?session=keep-session");

  const filter = page.getByRole("group", { name: "Pi session filter" });
  const row = page.getByText("Put this away").first();
  await row.hover();
  await page.getByRole("button", { name: "Archive session" }).first().click();
  await expect(page.getByText("Put this away")).toHaveCount(0);
  await expect(page.getByText("Keep this one").first()).toBeVisible();

  await filter.getByRole("button", { name: "Archived" }).click();
  await expect(filter.getByRole("button", { name: "Archived" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("Keep this one")).toHaveCount(0);
  await page.getByText("Put this away").first().hover();
  await page.getByRole("button", { name: "Restore session" }).first().click();
  await expect(page.getByText("No archived Pi sessions")).toBeVisible();

  await filter.getByRole("button", { name: "Active" }).click();
  await expect(page.getByText("Put this away").first()).toBeVisible();
  expect(patches).toEqual([{ archived: true }, { archived: false }]);
});

test("archives a project from the rail and restores it from project search", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "desktop project rail test");
  const archived: ArchivedProject[] = [];
  const requests = await mockWorkspace(page, ["project-a", "project-b"], archived);
  await page.goto("/");
  const rail = page.getByRole("navigation", { name: "Project workspaces" });
  await expect(rail.getByTitle("/tmp/project-b")).toBeVisible();

  await rail.getByTitle("/tmp/project-b").click({ button: "right" });
  await page.getByRole("menu", { name: "project-b actions" }).getByRole("menuitem", { name: "Archive project" }).click();
  await expect(page.getByRole("status")).toContainText("Archived project-b");
  await expect(rail.getByTitle("/tmp/project-b")).toHaveCount(0);
  expect(requests).toEqual([{ path: "/tmp/project-b", cwd: "/tmp/project-b", label: "project-b", archivedAt: expect.any(Number), archived: true }]);
  // The rail stays pruned after a reload: the archive lives on the server.
  await page.reload();
  await expect(rail.getByTitle("/tmp/project-a")).toBeVisible();
  await expect(rail.getByTitle("/tmp/project-b")).toHaveCount(0);

  await rail.getByRole("button", { name: "Search projects" }).click();
  const search = page.getByRole("dialog", { name: "Search projects" });
  await expect(search.getByText("1 projects · 1 archived")).toBeVisible();
  await search.getByRole("textbox", { name: "Search projects" }).fill("project-b");
  const archivedGroup = search.getByRole("group", { name: "Archived projects" });
  await expect(archivedGroup.getByRole("option", { name: /project-b/ })).toBeVisible();
  await search.getByRole("textbox", { name: "Search projects" }).press("Enter");
  await expect(rail.getByTitle("/tmp/project-b")).toHaveAttribute("aria-current", "page");
  await expect.poll(() => requests.at(-1)).toEqual({ path: "/tmp/project-b", archived: false });
  expect(archived).toEqual([]);
});

test("archives a project from the mobile switcher and restores it", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.startsWith("mobile"), "mobile project switcher test");
  await page.addInitScript(() => window.sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  const archived: ArchivedProject[] = [];
  const requests = await mockWorkspace(page, ["mobile-a", "mobile-b"], archived);
  await page.goto("/");
  await page.getByRole("button", { name: "Switch project" }).click();
  const menu = page.getByRole("menu", { name: "Project workspaces" });
  await menu.getByRole("button", { name: "Archive mobile-b" }).click();
  await expect(page.getByRole("status")).toContainText("Archived mobile-b");
  await expect(menu.getByRole("menuitem", { name: "mobile-b" })).toHaveCount(0);
  expect(requests).toHaveLength(1);

  await menu.getByRole("button", { name: "Archived projects (1)" }).click();
  const search = page.getByRole("dialog", { name: "Search projects" });
  await search.getByRole("group", { name: "Archived projects" }).getByRole("option", { name: /mobile-b/ }).click();
  await expect(page.getByRole("button", { name: "Switch project" })).toContainText("mobile-b");
  await expect.poll(() => archived.length).toBe(0);
});

test("a first visit opens the newest project that isn't archived", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "desktop project rail test");
  const session = (name: string, minute: number) => ({
    id: `session-${name}`, path: `/tmp/${name}/session.jsonl`, cwd: `/tmp/${name}`, projectRoot: `/tmp/${name}`,
    created: "2026-08-03T00:00:00.000Z", modified: `2026-08-03T00:0${minute}:00.000Z`, messageCount: 1, firstMessage: `Work in ${name}`,
  });
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [session("kept", 1), session("shelved", 2)], runningSessionIds: [] } }));
  await page.route("**/api/cwd/validate", (route) => route.fulfill({ json: { success: true, cwd: (route.request().postDataJSON() as { cwd: string }).cwd } }));
  const patches: unknown[] = [];
  await page.route("**/api/archive/projects", (route) => {
    if (route.request().method() === "PATCH") patches.push(route.request().postDataJSON());
    return route.fulfill({ json: { projects: [{ path: "/tmp/shelved", cwd: "/tmp/shelved", label: "shelved", archivedAt: 1 }] } });
  });
  await mockStatusStream(page);
  await page.goto("/");
  const rail = page.getByRole("navigation", { name: "Project workspaces" });
  await expect(rail.getByTitle("/tmp/kept")).toHaveAttribute("aria-current", "page");
  await expect(rail.getByTitle("/tmp/shelved")).toHaveCount(0);
  expect(patches).toEqual([]);
});
