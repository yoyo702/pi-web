import { expect, test } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";
import type { SessionGroup } from "../lib/session-groups";

test.use({ mockSessionGroups: false });

test("group headers retain activity, create a grouped chat, and move an entire tree including archived forks", async ({ page, isMobile }, testInfo) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  const child = { ...session, id: "active-child", name: "Active fork", parentSessionId: session.id };
  const archived = { ...session, id: "archived-child", name: "Archived fork", parentSessionId: child.id, archived: true };
  const separate = { ...session, id: "separate-root", name: "Independent task" };
  const created = { ...session, id: "created-in-group", path: `${session.cwd}/created.jsonl`, name: "New grouped conversation", firstMessage: "(no messages)", messageCount: 0 };
  const sessions = [session, child, archived, separate];
  let groups: SessionGroup[] = [
    { id: "feature", name: "Feature", projectRoot: session.projectRoot, sessionIds: [session.id, child.id, separate.id], revision: 1 },
    { id: "verification", name: "Verification", projectRoot: session.projectRoot, sessionIds: [archived.id], revision: 1 },
  ];
  const moves: Record<string, unknown>[] = [];
  await page.route("**/api/session-groups", async (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      moves.push(body);
      const members = new Set(body.includeDescendants ? [session.id, child.id, archived.id] : [body.sessionId]);
      groups = groups.map((group) => ({ ...group, sessionIds: [...group.sessionIds.filter((id) => !members.has(id)), ...(group.id === body.groupId ? [...members] : [])], revision: group.revision + 1 }));
    }
    await route.fulfill({ json: { groups } });
  });
  const createRequests: unknown[] = [];
  let createFails = true;
  await page.route("**/api/sessions/new", async (route) => {
    createRequests.push(route.request().postDataJSON());
    if (createFails) return route.fulfill({ status: 503, json: { error: "Session storage unavailable" } });
    sessions.push(created);
    groups = groups.map((group) => group.id === "feature" ? { ...group, sessionIds: [...group.sessionIds, created.id], revision: group.revision + 1 } : group);
    await route.fulfill({ json: { session: created, groups } });
  });
  const sent: Record<string, unknown>[] = [];
  await page.route(`**/api/sessions/${created.id}?*`, (route) => route.fulfill({ json: { sessionId: created.id, filePath: created.path, info: created, leafId: null, tree: [], context: { messages: [], entryIds: [], thinkingLevel: "medium", model: { provider: "openai-codex", modelId: "gpt-5.6-sol" } } } }));
  await page.route(`**/api/sessions/${created.id}/state`, (route) => route.fulfill({ json: { running: false } }));
  await page.route(`**/api/agent/${created.id}/events`, (route) => route.fulfill({ headers: { "Content-Type": "text/event-stream" }, body: `data: ${JSON.stringify({ type: "connected", sessionId: created.id })}\n\n` }));
  await page.route(`**/api/agent/${created.id}`, (route) => {
    if (route.request().method() === "POST") sent.push(route.request().postDataJSON());
    return route.fulfill({ json: { success: true, data: [], running: false } });
  });
  await page.route("**/api/agent/running/events", (route) => route.fulfill({ headers: { "Content-Type": "text/event-stream" }, body: [
    { type: "running", runningSessionIds: [child.id] },
    { type: "notifications", unread: 0, notifications: [
      { id: "read-reply", kind: "pi", event: "completed", targetId: session.id, cwd: session.cwd, title: "Reply needed", detail: "Choose next steps", replyPending: true, read: true, createdAt: Date.now() },
      { id: "active-reply", kind: "pi", event: "completed", targetId: child.id, cwd: session.cwd, title: "Old reply", replyPending: true, read: true, createdAt: Date.now() - 1 },
    ] },
  ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") }));
  await mockRunningSession(page, undefined, { busy: false });
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions, runningSessionIds: [child.id] } }));
  await page.reload();
  if (isMobile) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  const feature = page.getByRole("region", { name: "Session group: Feature", exact: true });
  const verification = page.getByRole("region", { name: "Session group: Verification", exact: true });
  const row = (id: string) => page.locator(`[data-chat="${id}"]`);
  await expect(feature.getByRole("status", { name: "1 running", exact: true })).toBeVisible();
  await expect(feature.getByRole("status", { name: "1 awaiting reply", exact: true })).toBeVisible();
  await feature.getByRole("button", { name: "Collapse group: Feature", exact: true }).click();
  await expect(row(session.id)).toBeHidden();
  await expect(feature.getByRole("status", { name: "1 running", exact: true })).toBeVisible();
  await expect(feature.getByRole("status", { name: "1 awaiting reply", exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("collapsed-group-activity.png") });
  const newChat = feature.getByRole("button", { name: "New session in group: Feature", exact: true });
  await newChat.click();
  await expect(feature.getByRole("alert")).toContainText("Session storage unavailable");
  await expect(page).toHaveURL(new RegExp(`session=${session.id}`));
  createFails = false;
  await newChat.click();
  await expect(page).toHaveURL(/session=created-in-group/);
  expect(createRequests).toEqual([{ cwd: session.cwd, groupId: "feature" }, { cwd: session.cwd, groupId: "feature" }]);
  expect(sent.filter((body) => body.type === "prompt")).toHaveLength(0);
  const input = page.getByPlaceholder("Message… Type / for commands, @ for files");
  await input.fill("Continue this feature");
  await input.press("Enter");
  await expect.poll(() => sent.filter((body) => body.type === "prompt").length).toBe(1);
  if (isMobile) {
    await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
    await expect(feature).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("button", { name: "Workspace", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page).toHaveURL(/session=created-in-group/);
    await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  }
  await expect(feature.locator(`[data-chat="${created.id}"]`)).toBeVisible();
  await row(session.id).getByRole("button", { name: "Manage Start the task", exact: true }).click();
  await page.getByRole("menuitem", { name: /^(Move to group|Group: )/ }).click();
  const move = page.getByRole("dialog", { name: "Move session to group", exact: true });
  await expect(move.getByRole("radio", { name: "Only this session", exact: true })).toBeChecked();
  await move.getByRole("radio", { name: "Entire fork tree (3)", exact: true }).check();
  await expect(move).toContainText("including archived forks");
  await move.getByRole("combobox", { name: "Session group" }).selectOption("verification");
  await page.screenshot({ path: testInfo.outputPath("move-fork-tree.png") });
  await move.getByRole("button", { name: "Move session", exact: true }).click();
  await expect(move).toBeHidden();
  expect(moves.at(-1)).toEqual({ action: "assign", sessionId: session.id, groupId: "verification", includeDescendants: true });
  await expect(verification.locator(`[data-chat="${session.id}"]`)).toBeVisible();
  await expect(verification.locator(`[data-chat="${child.id}"]`)).toBeVisible();
  await expect(feature.locator(`[data-chat="${separate.id}"]`)).toBeVisible();
  await expect(verification.getByRole("status", { name: "1 running", exact: true })).toBeVisible();
  await expect(verification.getByRole("status", { name: "1 awaiting reply", exact: true })).toBeVisible();
  await page.getByRole("group", { name: "Pi session filter", exact: true }).getByRole("button", { name: "Archived", exact: true }).click();
  await expect(verification.locator(`[data-chat="${archived.id}"]`)).toBeVisible();
});
