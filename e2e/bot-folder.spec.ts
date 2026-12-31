import { mockRunningSession, session } from "./support/mock-running-session";
import { expect, test } from "./support/test";

const L7 = { id: "l7-000001", name: "L7" }, QA = { id: "qa-000002", name: "QA" };
const work = (id: string, bot: typeof L7, title: string) => ({ ...session, id, path: `${session.cwd}/${id}.jsonl`, name: `[${bot.name}] ${title}`, bot });

test("sessions of Bots lie in a folder of their own, below the user's, in every view", async ({ page, isMobile }, testInfo) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await mockRunningSession(page, undefined, { busy: false });
  let sessions: object[] = [session, work("w1", L7, "Write the lobby docs"), work("w2", L7, "Look for mistakes")];
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions, runningSessionIds: ["w2"] } }));
  const open = async () => { await page.reload(); if (isMobile) await page.getByRole("button", { name: "Show sidebar", exact: true }).click(); };
  await open();
  const row = (id: string) => page.locator(`[data-chat="${id}"]`), folder = page.getByRole("region", { name: "Session group: Bots · L7" });
  await expect(row(session.id)).toBeVisible();
  await expect(folder).toContainText("2");
  await expect(row("w1")).toBeHidden();
  await expect(page.getByRole("region", { name: "Session group: Ungrouped" }).locator("[data-chat]")).toHaveCount(1);
  for (const view of ["tree", "recent", "groups"]) {
    await page.getByRole("group", { name: "Session display" }).getByRole("button", { name: new RegExp(view, "i") }).click();
    await expect(row("w1")).toBeHidden();
    await expect(row(session.id)).toBeVisible();
  }
  await page.screenshot({ path: testInfo.outputPath("folded.png") });
  await folder.getByRole("button", { name: "Expand group: Bots · L7" }).click();
  await expect(row("w1")).toBeVisible();
  // The folder says whose it is.
  await expect(row("w1")).not.toContainText("[L7]");
  await page.screenshot({ path: testInfo.outputPath("open.png") });
  await open();
  await expect(row("w1")).toBeVisible();
  await folder.getByRole("button", { name: "Collapse group: Bots · L7" }).click();
  // A search looks into it.
  await page.getByRole("searchbox", { name: "Search Pi sessions" }).fill("lobby");
  await expect(row("w1")).toBeVisible();
  await expect(row("w2")).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Search Pi sessions" }).fill("");
  await expect(row("w1")).toBeHidden();

  sessions = [...sessions, work("w3", QA, "Test it")];
  await open();
  await page.getByRole("button", { name: "Expand group: Bots", exact: true }).click();
  await expect(page.getByRole("region", { name: "Session group: QA" }).locator("[data-chat]")).toHaveCount(1);
  await expect(page.getByRole("region", { name: "Session group: L7" }).locator("[data-chat]")).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath("two.png") });
});

test("Claude's list keeps them apart too", async ({ page, isMobile }) => {
  test.skip(isMobile, "the same list");
  await mockRunningSession(page, undefined, { busy: false });
  const claude = (id: string, title: string, more = {}) => ({ id, title, firstMessage: title, cwd: session.cwd, gitBranch: null, createdAt: null, updatedAt: session.modified, size: 10, archived: false, runtime: null, ...more });
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [claude("c1", "Mine"), claude("c2", "[L7] Review", { bot: L7 })], nextCursor: null } }));
  await page.reload();
  await page.getByRole("navigation", { name: "Sidebar modules" }).getByRole("button", { name: "Agents" }).click();
  await page.getByRole("button", { name: /Claude/ }).first().click();
  await expect(page.locator('[data-chat="c1"]')).toBeVisible();
  await expect(page.locator('[data-chat="c2"]')).toBeHidden();
  await page.getByRole("button", { name: "Expand group: Bots · L7" }).click();
  await expect(page.locator('[data-chat="c2"]')).toContainText("Review");
});

test("a new browser starts in the user's own project, not where a Bot worked last", async ({ page, isMobile }) => {
  test.skip(isMobile, "the same choice");
  const later = { modified: "2026-09-28T00:00:00.000Z" };
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { runningSessionIds: [], sessions: [session,
    { ...session, ...later, id: "chat", cwd: "/x/bots/l7-3d7930/workspace", projectRoot: "/x/bots/l7-3d7930/workspace" },
    { ...work("w9", L7, "Elsewhere"), ...later, cwd: "/tmp/other", projectRoot: "/tmp/other" }] } }));
  await page.goto("/");
  await expect(page.locator(`[data-chat="${session.id}"]`)).toBeVisible();
  await expect(page.getByText(session.cwd, { exact: true }).first()).toBeVisible();
});

test("sessions that only ever ran elsewhere lie folded apart, in Pi's list and in Codex's", async ({ page, isMobile }, testInfo) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await mockRunningSession(page, undefined, { busy: false });
  const outside = { ...session, id: "cli", path: `${session.cwd}/cli.jsonl`, name: "From a terminal", here: false };
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [{ ...session, here: true }, outside], runningSessionIds: [] } }));
  await page.reload();
  if (isMobile) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
  const row = (id: string) => page.locator(`[data-chat="${id}"]`), folder = page.getByRole("region", { name: "Session group: From elsewhere" });
  await expect(row(session.id)).toBeVisible();
  await expect(folder).toContainText("1");
  await expect(row("cli")).toBeHidden();
  await page.getByRole("searchbox", { name: "Search Pi sessions" }).fill("terminal");
  await expect(row("cli")).toBeVisible();
  await page.getByRole("searchbox", { name: "Search Pi sessions" }).fill("");
  await folder.getByRole("button", { name: "Expand group: From elsewhere" }).click();
  await expect(row("cli")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("elsewhere.png") });
  if (isMobile) return;

  const thread = (id: string, name: string, here: boolean) => ({ id, name, cwd: session.cwd, updatedAt: session.modified, archived: false, runtime: null, here });
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [thread("x1", "Mine", true), thread("x2", "Codex Desktop", false)], nextCursor: null } }));
  await page.getByRole("navigation", { name: "Sidebar modules" }).getByRole("button", { name: "Agents" }).click();
  await page.getByRole("button", { name: /Codex/ }).first().click();
  await expect(page.locator('[data-chat="x1"]')).toBeVisible();
  await expect(page.locator('[data-chat="x2"]')).toBeHidden();
  await page.getByRole("button", { name: "Expand group: From elsewhere" }).last().click();
  await expect(page.locator('[data-chat="x2"]')).toContainText("Codex Desktop");
});
