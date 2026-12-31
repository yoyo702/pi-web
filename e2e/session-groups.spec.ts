import { expect, test } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";
import type { SessionGroup } from "../lib/session-groups";

test.use({ mockSessionGroups: false });

test("feature groups support bulk membership, project labels, moving, rename, persistence and safe removal", async ({ page, isMobile }, testInfo) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  let groups: SessionGroup[] = [];
  let failure: string | null = null;
  let counter = 0;
  const other = { ...session, id: "group-second", name: "Implement login", parentSessionId: session.id, path: `${session.cwd}/second.jsonl` };
  const foreign = { ...session, id: "foreign-session", cwd: "/tmp/other-project", projectRoot: "/tmp/other-project", name: "Other project task" };
  await page.route("**/api/session-groups", async (route) => {
    if (route.request().method() === "PATCH") {
      if (failure) return route.fulfill({ status: 503, json: { error: failure } });
      const body = route.request().postDataJSON();
      if (body.action === "save") {
        const previous = groups.find((group) => group.id === body.id);
        groups = groups.filter((group) => group.id !== body.id).map((group) => ({ ...group, sessionIds: group.sessionIds.filter((id) => !body.sessionIds.includes(id)) }));
        groups.push({ id: previous?.id ?? `feature-${++counter}`, projectRoot: body.projectRoot, name: body.name, sessionIds: body.sessionIds, revision: (previous?.revision ?? 0) + 1 });
      } else if (body.action === "assign") {
        groups = groups.map((group) => ({ ...group, sessionIds: [...group.sessionIds.filter((id) => id !== body.sessionId), ...(group.id === body.groupId ? [body.sessionId] : [])], revision: group.revision + 1 }));
      } else if (body.action === "delete") groups = groups.filter((group) => group.id !== body.id);
    }
    return route.fulfill({ json: { groups } });
  });
  await mockRunningSession(page, undefined, { busy: false });
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [session, other, foreign], runningSessionIds: [] } }));
  await page.reload();
  if (isMobile) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  const row = (id: string) => page.locator(`[data-chat="${id}"]`);
  await expect(row(session.id)).toBeVisible();
  await expect(row(session.id)).toContainText("pi-web-reliability");
  await page.getByRole("button", { name: "New session group", exact: true }).click();
  let editor = page.getByRole("dialog", { name: "New session group", exact: true });
  await expect(editor).toContainText(session.cwd);
  await expect(editor.getByRole("checkbox")).toHaveCount(2);
  await expect(editor.getByRole("checkbox", { name: "Other project task" })).toHaveCount(0);
  await editor.getByRole("textbox", { name: "Group name" }).fill("Sign-in redesign");
  await editor.getByRole("button", { name: "Select shown" }).click();
  await expect(editor).toContainText("2 selected");
  failure = "Group storage unavailable";
  await editor.getByRole("button", { name: "Save group" }).click();
  await expect(editor.getByRole("alert")).toContainText(failure);
  await expect(editor.getByRole("textbox", { name: "Group name" })).toHaveValue("Sign-in redesign");
  await expect(editor.getByRole("checkbox").first()).toBeChecked();
  failure = null;
  await editor.getByRole("button", { name: "Save group" }).click();
  await expect(editor).toBeHidden();
  const section = (name: string) => page.getByRole("region", { name: `Session group: ${name}`, exact: true });
  await expect(section("Sign-in redesign").locator("[data-chat]")).toHaveCount(2);
  await expect(row(session.id)).toContainText("Sign-in redesign");
  await expect(row(foreign.id)).toHaveCount(0);
  await page.getByRole("group", { name: "Pi session filter" }).getByRole("button", { name: "Archived", exact: true }).click();
  await expect(page.getByText("No archived Pi sessions", { exact: true })).toBeVisible();
  await expect(section("Sign-in redesign")).toHaveCount(0);
  await page.getByRole("group", { name: "Pi session filter" }).getByRole("button", { name: "Active", exact: true }).click();
  await expect(section("Sign-in redesign").locator("[data-chat]")).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath("session-groups.png") });
  await row(session.id).getByTitle("Collapse forks", { exact: true }).click();
  await expect(row(other.id)).toHaveCount(0);
  await section("Sign-in redesign").getByRole("button", { name: "Collapse group: Sign-in redesign" }).click();
  await expect(row(session.id)).toBeHidden();
  await section("Sign-in redesign").getByRole("button", { name: "Expand group: Sign-in redesign" }).click();
  await expect(row(other.id)).toHaveCount(0);
  await row(session.id).getByTitle("Expand forks", { exact: true }).click();
  await expect(row(other.id)).toBeVisible();
  await row(other.id).getByRole("button", { name: "Manage Implement login", exact: true }).click();
  await page.getByRole("menuitem", { name: /^(Move to group|Group: )/ }).click();
  const move = page.getByRole("dialog", { name: "Move session to group" });
  await move.getByRole("combobox", { name: "Session group" }).selectOption("");
  await move.getByRole("button", { name: "Move session", exact: true }).click();
  await expect(section("Ungrouped").locator(`[data-chat="${other.id}"]`)).toBeVisible();
  await page.getByRole("button", { name: "Edit group: Sign-in redesign" }).click();
  editor = page.getByRole("dialog", { name: "Edit session group" });
  await editor.getByRole("textbox", { name: "Group name" }).fill("Authentication");
  await editor.getByRole("button", { name: "Save group" }).click();
  await expect(section("Authentication")).toBeVisible();
  await page.getByRole("searchbox", { name: "Search Pi sessions" }).fill("Authentication");
  await expect(row(session.id)).toBeVisible();
  await expect(row(other.id)).toHaveCount(0);
  await page.reload();
  if (isMobile) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  await expect(section("Authentication")).toBeVisible();
  await expect(section("Ungrouped").locator(`[data-chat="${other.id}"]`)).toBeVisible();
  await page.getByRole("button", { name: "Edit group: Authentication" }).click();
  editor = page.getByRole("dialog", { name: "Edit session group" });
  await editor.getByRole("button", { name: "Delete group" }).click();
  await editor.getByRole("button", { name: "Ungroup sessions" }).click();
  await expect(section("Authentication")).toHaveCount(0);
  await expect(section("Ungrouped").locator("[data-chat]")).toHaveCount(2);
  await page.getByRole("button", { name: "Tree view", exact: true }).click();
  await expect(row(other.id)).toBeVisible();
  await expect(row(other.id)).toContainText("pi-web-reliability");
  await row(other.id).getByRole("button", { name: "Manage Implement login", exact: true }).click();
  await page.getByRole("menuitem", { name: /^(Move to group|Group: )/ }).click();
  await page.getByRole("dialog", { name: "Move session to group" }).getByRole("button", { name: "New group", exact: true }).click();
  editor = page.getByRole("dialog", { name: "New session group", exact: true });
  await expect(editor.getByRole("checkbox")).toHaveCount(2);
  await expect(editor.getByRole("checkbox", { name: "Implement login", exact: true })).toBeChecked();
  await expect(editor.getByRole("checkbox", { name: "Start the task", exact: true })).not.toBeChecked();
  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
});

test("grouped fork trees collapse independently and locating a nested session opens its ancestors", async ({ page, isMobile }) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  const fork = (id: string, name: string, parentSessionId?: string) => ({ ...session, id, name, parentSessionId, path: `${session.cwd}/${id}.jsonl` });
  const first = fork("first-root", "First tree");
  const middle = fork("first-middle", "Middle fork", first.id);
  const nested = { ...session, parentSessionId: middle.id };
  const second = fork("second-root", "Second tree");
  const sibling = fork("second-child", "Second child", second.id);
  const separated = fork("separated-child", "Outside work", session.id);
  const groups = [
    { id: "feature", name: "Feature", projectRoot: session.projectRoot, revision: 1, sessionIds: [first.id, middle.id, session.id, second.id, sibling.id] },
    { id: "separate", name: "Separate", projectRoot: session.projectRoot, revision: 1, sessionIds: [separated.id] },
  ];
  await page.route("**/api/session-groups", (route) => route.fulfill({ json: { groups } }));
  await mockRunningSession(page, undefined, { busy: false });
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [first, middle, nested, second, sibling, separated], runningSessionIds: [] } }));
  await page.reload();
  if (isMobile) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  const row = (id: string) => page.locator(`[data-chat="${id}"]`);
  const group = page.getByRole("region", { name: "Session group: Feature", exact: true });
  await expect(group.locator("[data-chat]")).toHaveCount(5);
  await expect(row(session.id).getByTitle("Collapse forks", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Session group: Separate", exact: true }).locator(`[data-chat="${separated.id}"]`)).toBeVisible();
  await row(first.id).getByTitle("Collapse forks", { exact: true }).click();
  await expect(row(middle.id)).toHaveCount(0);
  await expect(row(session.id)).toHaveCount(0);
  await expect(row(sibling.id)).toBeVisible();
  await row(second.id).getByTitle("Collapse forks", { exact: true }).click();
  await expect(row(sibling.id)).toHaveCount(0);
  await row(first.id).getByTitle("Expand forks", { exact: true }).click();
  await row(middle.id).getByTitle("Collapse forks", { exact: true }).click();
  await group.getByRole("button", { name: "Collapse group: Feature", exact: true }).click();
  await expect(row(first.id)).toBeHidden();
  if (isMobile) await page.getByRole("button", { name: "Workspace", exact: true }).click();
  await page.getByRole("button", { name: "Locate current session in list", exact: true }).click();
  await expect(row(session.id)).toBeVisible();
  await expect(row(session.id)).toBeFocused();
  await expect(row(sibling.id)).toHaveCount(0);
  const search = page.getByRole("searchbox", { name: "Search Pi sessions" });
  await search.fill("Middle fork");
  await expect(row(first.id)).toBeVisible();
  await expect(row(middle.id)).toBeVisible();
  await expect(row(second.id)).toHaveCount(0);
  await search.fill("Feature");
  await expect(row(sibling.id)).toBeVisible();
  await expect(row(session.id)).toBeVisible();
  await expect(row(separated.id)).toHaveCount(0);
  await search.fill("");
  await expect(row(sibling.id)).toHaveCount(0);
  await page.reload();
  if (isMobile) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  await expect(row(session.id)).toBeVisible();
  await expect(row(second.id).getByTitle("Expand forks", { exact: true })).toBeVisible();
  await expect(row(sibling.id)).toHaveCount(0);
  await group.getByRole("button", { name: "Collapse group: Feature", exact: true }).click();
  await page.reload();
  if (isMobile) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  await expect(group.getByRole("button", { name: "Expand group: Feature", exact: true })).toBeVisible();
  await expect(row(first.id)).toBeHidden();
});

test("an accepted group save closes immediately while a background refresh is stalled", async ({ page, isMobile }) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  let groups: SessionGroup[] = [];
  let holdReads = false;
  let release: (() => void) | undefined;
  let released = false;
  const barrier = new Promise<void>((resolve) => { release = () => { released = true; resolve(); }; });
  let acknowledge: (() => void) | undefined;
  const acknowledgment = new Promise<void>((resolve) => { acknowledge = resolve; });
  let stalledReads = 0;
  await page.route("**/api/session-groups", async (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      groups = [{ id: "saved", name: body.name, projectRoot: body.projectRoot, sessionIds: body.sessionIds, revision: 1 }];
      await acknowledgment;
    } else if (holdReads && !released) { stalledReads++; await barrier; }
    await route.fulfill({ json: { groups } });
  });
  // Phones read every list at once when the tab comes back.
  await page.route("**/api/archive/snapshot", async (route) => {
    if (holdReads && !released) { stalledReads++; await barrier; }
    await route.fulfill({ json: { "/api/session-groups": { groups } } });
  });
  await mockRunningSession(page, undefined, { busy: false });
  if (isMobile) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  await page.getByRole("button", { name: "New session group", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New session group", exact: true });
  await dialog.getByRole("textbox", { name: "Group name" }).fill("Saved feature");
  holdReads = true;
  try {
    await dialog.getByRole("button", { name: "Save group", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Saving…", exact: true })).toBeVisible();
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect.poll(() => stalledReads).toBeGreaterThan(0);
    acknowledge?.();
    await expect(dialog).toBeHidden({ timeout: 2000 });
    await expect(page.getByRole("region", { name: "Session group: Saved feature", exact: true })).toBeVisible();
  } finally { acknowledge?.(); release?.(); }
});
