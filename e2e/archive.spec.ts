import { expect, test, type Page } from "@playwright/test";

// Archiving, pins and favorites are pi-web state (the server's archive.json and
// the browser's workspaces). These tests mock the archive, favorites and
// session endpoints with in-memory state, so nothing is written.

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

async function mockWorkspace(page: Page, projects: string[], archived: ArchivedProject[], catalogs: { codex?: unknown[]; claude?: unknown[] } = {}) {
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
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: catalogs.codex ?? [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: catalogs.claude ?? [], nextCursor: null } }));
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
  const favorites: Array<{ path: string; cwd: string; label: string; favoritedAt: number }> = [];
  await page.route("**/api/favorites/projects", (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON() as { path: string; cwd: string; label: string; favorite: boolean };
      requests.push(body);
      const others = favorites.filter((project) => project.path !== body.path);
      favorites.splice(0, favorites.length, ...(body.favorite ? [{ path: body.path, cwd: body.cwd, label: body.label, favoritedAt: Date.now() }, ...others] : others));
    }
    return route.fulfill({ json: { projects: favorites } });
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
  const tabs = search.getByRole("tablist", { name: "Project filter" });
  await expect(tabs.getByRole("tab", { name: "All 1" })).toHaveAttribute("aria-selected", "true");
  // All holds only open projects.
  await search.getByRole("textbox", { name: "Search projects" }).fill("project-b");
  await expect(search.getByText("No matching projects")).toBeVisible();
  // Archived lists every archived project without typing, and typing filters it.
  await search.getByRole("textbox", { name: "Search projects" }).fill("");
  await tabs.getByRole("tab", { name: "Archived 1" }).click();
  await expect(search.getByRole("option", { name: /project-b/ })).toBeVisible();
  await search.getByRole("textbox", { name: "Search projects" }).fill("nothing");
  await expect(search.getByText("No matching projects")).toBeVisible();
  await search.getByRole("textbox", { name: "Search projects" }).fill("project-b");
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

  await menu.getByRole("tab", { name: "Archived 1" }).click();
  await expect(menu.getByRole("menuitem", { name: "mobile-a" })).toHaveCount(0);
  await menu.getByRole("menuitem", { name: /mobile-b/ }).click();
  await expect(page.getByRole("button", { name: "Switch project" })).toContainText("mobile-b");
  await expect.poll(() => archived.length).toBe(0);
});

test("stars a project in project search and reopens it from Favorites after closing it", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "desktop project search test");
  const requests = await mockWorkspace(page, ["fav-a", "fav-b"], []);
  await page.goto("/");
  const rail = page.getByRole("navigation", { name: "Project workspaces" });
  await rail.getByRole("button", { name: "Search projects" }).click();
  const search = page.getByRole("dialog", { name: "Search projects" });
  const tabs = search.getByRole("tablist", { name: "Project filter" });
  await tabs.getByRole("tab", { name: "Favorites 0" }).click();
  await expect(search.getByText("No favorite projects")).toBeVisible();
  await tabs.getByRole("tab", { name: "All 2" }).click();
  await search.getByRole("button", { name: "Add fav-b to favorites" }).click();
  await expect(search.getByRole("button", { name: "Remove fav-b from favorites" })).toHaveAttribute("aria-pressed", "true");
  expect(requests).toEqual([{ path: "/tmp/fav-b", cwd: "/tmp/fav-b", label: "fav-b", favoritedAt: expect.any(Number), favorite: true }]);
  await page.keyboard.press("Escape");

  // A favorite stays listed once the project is closed, and choosing it reopens it.
  await rail.getByRole("button", { name: "Close fav-b" }).click();
  await expect(rail.getByTitle("/tmp/fav-b")).toHaveCount(0);
  await page.reload();
  await rail.getByRole("button", { name: "Search projects" }).click();
  await tabs.getByRole("tab", { name: "Favorites 1" }).click();
  await expect(search.getByRole("option")).toHaveCount(1);
  await expect(search.getByRole("option", { name: /fav-b.*Closed/ })).toBeVisible();
  await search.getByRole("textbox", { name: "Search projects" }).press("Enter");
  await expect(rail.getByTitle("/tmp/fav-b")).toHaveAttribute("aria-current", "page");

  // Pin is separate: it only orders the rail.
  await rail.getByTitle("/tmp/fav-b").click({ button: "right" });
  await expect(page.getByRole("menu", { name: "fav-b actions" }).getByRole("menuitem", { name: "Remove from favorites" })).toBeVisible();
  await expect(page.getByRole("menu", { name: "fav-b actions" }).getByRole("menuitem", { name: "Pin project" })).toBeVisible();
});

test("stars a project from the mobile switcher and reopens it from Favorites", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.startsWith("mobile"), "mobile project switcher test");
  await page.addInitScript(() => window.sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await mockWorkspace(page, ["mfav-a", "mfav-b"], []);
  await page.goto("/");
  await page.getByRole("button", { name: "Switch project" }).click();
  const menu = page.getByRole("menu", { name: "Project workspaces" });
  await menu.getByRole("button", { name: "Add mfav-b to favorites" }).click();
  await menu.getByRole("button", { name: "Close mfav-b" }).click();
  await expect(menu.getByRole("menuitem", { name: /mfav-b/ })).toHaveCount(0);
  await menu.getByRole("tab", { name: "Favorites 1" }).click();
  await expect(menu.getByRole("menuitem")).toHaveCount(1);
  await expect(menu.getByRole("button", { name: "Close mfav-b" })).toHaveCount(0);
  await menu.getByRole("menuitem", { name: /mfav-b/ }).click();
  await expect(page.getByRole("button", { name: "Switch project" })).toContainText("mfav-b");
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

test("stars conversations into Favorites in Recent conversations and the quick switcher", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "desktop activity center and quick switcher test");
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  await mockWorkspace(page, ["fav-a"], [], {
    codex: [{ id: "fav-codex", name: "Refactor tabs", cwd: "/tmp/fav-b", updatedAt: minutesAgo(30) }],
    claude: [{ id: "fav-claude", title: "Review docs", firstMessage: null, cwd: "/tmp/fav-a", projectRoot: "/tmp/fav-a", updatedAt: minutesAgo(1), runtime: null }],
  });
  const favorites: Array<Record<string, unknown>> = [];
  const patches: Array<Record<string, unknown>> = [];
  await page.route("**/api/favorites", (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON() as Record<string, unknown> & { favorite: boolean };
      patches.push(body);
      const others = favorites.filter((favorite) => favorite.kind !== body.kind || favorite.id !== body.id);
      const { favorite, ...entry } = body;
      favorites.splice(0, favorites.length, ...(favorite ? [{ ...entry, favoritedAt: Date.now() }, ...others] : others));
    }
    return route.fulfill({ json: { favorites } });
  });
  await page.goto("/");
  const openRecent = async () => {
    await page.locator(".center-workspace").getByRole("button", { name: "Workspace activity" }).click();
    return page.getByRole("dialog", { name: "Workspace activity" }).getByRole("region", { name: "Recent conversations" });
  };
  let recent = await openRecent();
  await recent.getByRole("button", { name: "Add Refactor tabs to favorites" }).click();
  const group = recent.getByRole("group", { name: "Favorite conversations" });
  await expect(group.getByRole("button", { name: /Refactor tabs ·/ })).toBeVisible();
  await expect(recent.getByRole("button", { name: /Refactor tabs ·/ })).toHaveCount(1);
  expect(patches).toEqual([{ kind: "codex", id: "fav-codex", title: "Refactor tabs", cwd: "/tmp/fav-b", favoritedAt: expect.any(Number), favorite: true }]);
  await page.keyboard.press("Escape");

  // The quick switcher lists favorites of every project first, even without a query.
  await page.keyboard.press("ControlOrMeta+k");
  const switcher = page.getByRole("dialog", { name: "Quick switcher" });
  const conversations = switcher.getByRole("option").filter({ hasText: /Refactor tabs|Review docs/ });
  await expect(conversations).toHaveCount(2);
  await expect(conversations.nth(0)).toContainText("Refactor tabs");
  await expect(conversations.nth(0).getByLabel("Favorite")).toBeVisible();
  await page.keyboard.press("Escape");

  // Stored on the server: still starred after a reload; unstarring moves it back.
  await page.reload();
  recent = await openRecent();
  await expect(recent.getByRole("group", { name: "Favorite conversations" }).getByRole("button", { name: /Refactor tabs ·/ })).toBeVisible();
  await recent.getByRole("button", { name: "Remove Refactor tabs from favorites" }).click();
  await expect(recent.getByRole("group", { name: "Favorite conversations" })).toHaveCount(0);
  await expect(recent.getByRole("button", { name: /Refactor tabs ·/ })).toBeVisible();
  expect(patches.at(-1)).toEqual({ kind: "codex", id: "fav-codex", favorite: false });
});

test("stars a Pi session from the session list", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "row actions appear on hover");
  await mockWorkspace(page, ["fav-pi"], []);
  const patches: unknown[] = [];
  await page.route("**/api/favorites", (route) => {
    if (route.request().method() === "PATCH") patches.push(route.request().postDataJSON());
    return route.fulfill({ json: { favorites: patches.length ? [{ kind: "pi", id: "session-fav-pi", title: "Work in fav-pi", cwd: "/tmp/fav-pi", projectRoot: "/tmp/fav-pi", favoritedAt: 1 }] : [] } });
  });
  await page.goto("/");
  await page.getByText("Work in fav-pi").first().hover();
  await page.getByRole("button", { name: "Add Work in fav-pi to favorites" }).click();
  await expect(page.getByRole("button", { name: "Remove Work in fav-pi from favorites" })).toHaveAttribute("aria-pressed", "true");
  expect(patches).toEqual([{ kind: "pi", id: "session-fav-pi", title: "Work in fav-pi", cwd: "/tmp/fav-pi", projectRoot: "/tmp/fav-pi", favoritedAt: expect.any(Number), favorite: true }]);
});
