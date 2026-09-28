import { expect, test, type Page } from "@playwright/test";

// Favorite groups are pi-web state (the server's archive.json). The favorites
// endpoints are mocked here with in-memory state, so nothing is written.

type Favorite = { group?: string } & Record<string, unknown>;

async function mockFavorites(page: Page) {
  const state = {
    favorites: [{ kind: "claude", id: "grp-claude", title: "Plan release", cwd: "/tmp/grp-a", projectRoot: "/tmp/grp-a", favoritedAt: 2 }] as Favorite[],
    projects: [{ path: "/tmp/grp-a", cwd: "/tmp/grp-a", label: "grp-a", favoritedAt: 1 }] as Favorite[],
    files: [] as Favorite[],
  };
  const patches: Array<Record<string, unknown>> = [];
  await page.route("**/api/favorites", (route) => route.fulfill({ json: { favorites: state.favorites } }));
  await page.route("**/api/favorites/projects", (route) => route.fulfill({ json: { projects: state.projects } }));
  await page.route("**/api/favorites/files", (route) => route.fulfill({ json: { files: state.files } }));
  await page.route("**/api/favorites/groups", (route) => {
    const body = route.request().postDataJSON() as { target?: { type: string; kind?: string; id?: string; path?: string }; group?: string | null; from?: string; to?: string | null };
    patches.push(body);
    const regroup = (items: Favorite[], matches: (item: Favorite) => boolean, group: string | null | undefined) => items.map((item) => {
      if (!matches(item)) return item;
      const next = { ...item };
      if (group) next.group = group;
      else delete next.group;
      return next;
    });
    if (body.from !== undefined) {
      const inGroup = (item: Favorite) => item.group === body.from;
      state.favorites = regroup(state.favorites, inGroup, body.to);
      state.projects = regroup(state.projects, inGroup, body.to);
      state.files = regroup(state.files, inGroup, body.to);
    } else if (body.target?.type === "conversation") {
      state.favorites = regroup(state.favorites, (item) => item.kind === body.target!.kind && item.id === body.target!.id, body.group);
    } else if (body.target?.type === "project") {
      state.projects = regroup(state.projects, (item) => item.path === body.target!.path, body.group);
    }
    return route.fulfill({ json: { favorites: state.favorites, projects: state.projects, files: state.files } });
  });
  return patches;
}

async function mockWorkspace(page: Page) {
  const session = { id: "session-grp-a", path: "/tmp/grp-a/session.jsonl", cwd: "/tmp/grp-a", projectRoot: "/tmp/grp-a", created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 1, firstMessage: "Work in grp-a" };
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [session], runningSessionIds: [] } }));
  await page.route("**/api/cwd/validate", (route) => route.fulfill({ json: { success: true, cwd: (route.request().postDataJSON() as { cwd: string }).cwd } }));
  await page.route("**/api/archive/projects", (route) => route.fulfill({ json: { projects: [] } }));
  await page.route("**/api/terminals?*", (route) => route.fulfill({ json: { cwd: "/tmp/grp-a", terminals: [], stats: null } }));
  await page.route("**/api/worktrees?*", (route) => route.fulfill({ json: { projectRoot: "/tmp/grp-a", isGit: false, isTopLevel: true, worktrees: [] } }));
  await page.route("**/api/git/status?*", (route) => route.fulfill({ json: { isGitRepository: false, files: [] } }));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
}

test("groups starred conversations and projects under one set of names, renamed and ungrouped together", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "desktop activity center and project search test");
  const patches = await mockFavorites(page);
  await mockWorkspace(page);
  await page.goto("/");

  // A new group, from a starred conversation in Recent conversations.
  await page.locator(".center-workspace").getByRole("button", { name: "Workspace activity" }).click();
  const recent = page.getByRole("dialog", { name: "Workspace activity" }).getByRole("region", { name: "Recent conversations" });
  await recent.getByRole("button", { name: "Move Plan release to a group" }).click();
  const menu = page.getByRole("menu", { name: "Group for Plan release" });
  await expect(menu.getByRole("menuitemradio", { name: "No group" })).toHaveAttribute("aria-checked", "true");
  await menu.getByRole("textbox", { name: "New group name" }).fill("  Release  work ");
  await menu.getByRole("button", { name: "Add" }).click();
  await expect(menu).toHaveCount(0);
  const group = recent.getByRole("group", { name: "Release work group" });
  await expect(group.getByRole("button", { name: /Plan release ·/ })).toBeVisible();
  expect(patches).toEqual([{ target: { type: "conversation", kind: "claude", id: "grp-claude" }, group: "Release work" }]);
  await page.keyboard.press("Escape");

  // The same name is offered for a starred project, which then lists under it.
  const rail = page.getByRole("navigation", { name: "Project workspaces" });
  await rail.getByRole("button", { name: "Search projects" }).click();
  const search = page.getByRole("dialog", { name: "Search projects" });
  await search.getByRole("tab", { name: "Favorites 1" }).click();
  await search.getByRole("button", { name: "Move grp-a to a group" }).click();
  await page.getByRole("menu", { name: "Group for grp-a" }).getByRole("menuitemradio", { name: "Release work" }).click();
  await expect(search.getByRole("button", { name: "Rename group Release work" })).toBeVisible();
  expect(patches.at(-1)).toEqual({ target: { type: "project", path: "/tmp/grp-a" }, group: "Release work" });

  // Renaming a group renames it everywhere.
  await search.getByRole("button", { name: "Rename group Release work" }).click();
  await search.getByRole("textbox", { name: "Group name" }).fill("Shipping");
  await search.getByRole("textbox", { name: "Group name" }).press("Enter");
  await expect(search.getByRole("button", { name: "Rename group Shipping" })).toBeVisible();
  expect(patches.at(-1)).toEqual({ from: "Release work", to: "Shipping" });
  await search.getByRole("textbox", { name: "Search projects" }).press("Escape");
  await page.locator(".center-workspace").getByRole("button", { name: "Workspace activity" }).click();
  await expect(recent.getByRole("group", { name: "Shipping group" }).getByRole("button", { name: /Plan release ·/ })).toBeVisible();

  // Ungrouping keeps the conversation starred.
  await recent.getByRole("button", { name: "Ungroup Shipping" }).click();
  await expect(recent.getByRole("group", { name: "Shipping group" })).toHaveCount(0);
  await expect(recent.getByRole("group", { name: "Favorite conversations" }).getByRole("button", { name: /Plan release ·/ })).toBeVisible();
  expect(patches.at(-1)).toEqual({ from: "Shipping", to: null });
});

test("groups a starred project from the mobile project switcher", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.startsWith("mobile"), "mobile project switcher test");
  const patches = await mockFavorites(page);
  await mockWorkspace(page);
  await page.goto("/");

  await page.getByRole("button", { name: "Switch project" }).click();
  const menu = page.getByRole("menu", { name: "Project workspaces" });
  await menu.getByRole("tab", { name: "Favorites 1" }).click();
  await menu.getByRole("button", { name: "Move grp-a to a group" }).click();
  const groups = page.getByRole("menu", { name: "Group for grp-a" });
  await groups.getByRole("textbox", { name: "New group name" }).fill("Clients");
  await groups.getByRole("textbox", { name: "New group name" }).press("Enter");
  // The switcher stays open around its group menu.
  await expect(menu.getByRole("button", { name: "Rename group Clients" })).toBeVisible();
  expect(patches).toEqual([{ target: { type: "project", path: "/tmp/grp-a" }, group: "Clients" }]);
});
