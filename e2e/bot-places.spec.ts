import type { Page } from "@playwright/test";
import { makeBot, openProject, removeBot } from "./support/bots";
import { chatAction } from "./support/chat-list";
import { fakeCodexStreams } from "./support/chat-streams";
import { mockRunningSession, session } from "./support/mock-running-session";
import { expect, test } from "./support/test";

// Going between Bots, their settings and projects, and what is under way meanwhile. No model runs.
test.beforeEach(async ({ page, isMobile }) => {
  test.skip(isMobile, "The rail, the list and the chat side by side");
  test.setTimeout(90_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/models*", (route) => route.fulfill({ json: { models: {}, modelList: [] } }));
  await page.route("**/api/codex/models?*", (route) => route.fulfill({ json: { result: { data: [] } } }));
  await page.route("**/api/claude/chat/commands?*", (route) => route.fulfill({ json: { commands: [], models: [] } }));
  for (const kind of ["codex", "claude"]) await page.route(`**/api/${kind}/sessions?*`, (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
});
const botRow = (page: Page, name: string) => page.getByRole("region", { name: "Bots" }).getByRole("button", { name: new RegExp(`^${name}\\.`) });
const settingsOf = (page: Page, name: string) => page.getByRole("button", { name: `Settings of ${name}` });
const press = (page: Page, label: string, key: string) => page.getByLabel(label, { exact: true }).evaluate((element, name) => element.dispatchEvent(new KeyboardEvent("keydown", { key: name, keyCode: 229, bubbles: true, cancelable: true })), key);

test("Escape closes a Bot's settings or a question in the list, and stops the chat only when nothing is on top", async ({ page }, testInfo) => {
  const name = `Esc ${Date.now()}-${testInfo.workerIndex}`, bot = await makeBot(page, { name });
  const { agentPosts } = await mockRunningSession(page);
  const aborts = () => agentPosts.filter((body) => body.type === "abort").length;
  await settingsOf(page, name).click();
  const settings = page.getByRole("main", { name: `${name} settings` });
  await expect(settings).toBeVisible();
  await settings.getByRole("heading", { level: 1 }).click();
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);

  await chatAction(page, "Start the task", "Delete…");
  const row = page.locator(`[data-chat="${session.id}"]`);
  await expect(row.getByRole("button", { name: "Delete", exact: true })).toBeFocused();
  // An Enter that is still held down does not answer.
  await row.getByRole("button", { name: "Delete", exact: true }).evaluate((element) => {
    const held = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    if (element.dispatchEvent(held)) throw new Error("It would have deleted the chat");
  });
  await page.keyboard.press("Escape");
  await expect(row).toHaveAttribute("data-mode", "row");
  await expect(row).toBeFocused();
  expect(aborts()).toBe(0);
  await page.keyboard.press("Escape");
  await expect.poll(aborts).toBe(1);

  // The Enter that ends a composition is not the user's: Safari reports it with this key code only.
  await chatAction(page, "Start the task", "Rename");
  await page.getByLabel("New name of Start the task").fill("名字");
  await press(page, "New name of Start the task", "Enter");
  await expect(row).toHaveAttribute("data-mode", "rename");
  await removeBot(page, bot.id);
});

test("of two Bots chosen quickly the second opens, and never with the chats of the first", async ({ page }, testInfo) => {
  const tag = `${Date.now()}-${testInfo.workerIndex}`, first = await makeBot(page, { name: `First ${tag}` }), second = await makeBot(page, { name: `Second ${tag}` });
  await openProject(page, "/tmp", "Shared tmp");
  let slow = first.id;
  const waiting: (() => void)[] = [];
  await page.route("**/api/bots/chats?*", async (route) => {
    const id = new URL(route.request().url()).searchParams.get("id");
    if (id === slow) await new Promise<void>((resolve) => { waiting.push(resolve); });
    await route.fulfill({ json: { chats: id === first.id ? [{ engine: "claude", id: "0a0b0c0d-1111-4222-8333-444455556666", title: "Chat of the first", updatedAt: "2026-02-01T00:00:00.000Z", state: "idle" }] : [] } }).catch(() => undefined);
  });
  const release = () => { slow = ""; for (const go of waiting.splice(0)) go(); };
  await page.goto("/");
  await botRow(page, first.name).click();
  await botRow(page, second.name).click();
  await expect.poll(() => waiting.length).toBeGreaterThan(0);
  release();
  const who = page.locator(".bot-chats-who");
  await expect(who).toContainText(second.name, { timeout: 20_000 });
  await page.waitForTimeout(500);
  await expect(who).toContainText(second.name);

  await botRow(page, first.name).click();
  await expect(page.locator(".bot-chats")).toContainText("Chat of the first", { timeout: 20_000 });
  slow = second.id;
  await botRow(page, second.name).click();
  await expect(who).toContainText(second.name);
  await expect(page.locator(".bot-chats")).toContainText("Loading…");
  await expect(page.locator(".bot-chats")).not.toContainText("Chat of the first");
  release();
  await expect(page.locator(".bot-chats")).toContainText("No chats yet");
  for (const bot of [first, second]) await removeBot(page, bot.id);
});

test("Open session returns to the originating Bot conversation even when another chat is newer", async ({ page }, testInfo) => {
  const name = "Origin " + testInfo.workerIndex, bot = await makeBot(page, { name });
  const work = { id: "work", botId: bot.id, sessionId: "worker", chatId: "origin", title: "Test pricing", engine: "pi",
    projectRoot: "/tmp", cwd: "/tmp", projectLabel: "Shop", access: "read", status: "done", createdAt: 1, endedAt: Date.now() };
  const sessions = ["newest", "origin", "worker"].map(id => {
    const cwd = id === "worker" ? "/tmp" : bot.workspace;
    return { id, cwd, projectRoot: cwd, path: cwd + "/" + id + ".jsonl", firstMessage: id + " question",
      created: "2026-02-01T00:00:00.000Z", modified: "2026-02-01T00:00:00.000Z", messageCount: 2 };
  });
  await openProject(page, "/tmp", "Shop");
  await page.route("**/api/bots", route => route.fulfill({ json: { bots: [{ ...bot, works: [work] }] } }));
  await page.route("**/api/bots/chats?*", route => route.fulfill({ json: { chats: sessions.slice(0,2).map(s => ({ engine: "pi", id: s.id, title: s.firstMessage, updatedAt: s.modified, state: "idle" })) } }));
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions, runningSessionIds: [] } }));
  for (const info of sessions) {
    const id = info.id;
    await page.route(`**/api/sessions/${id}?*`, route => route.fulfill({ json: { sessionId: id, filePath: info.path, info, leafId: "a", tree: [], context: {
      messages: [{ role: "user", content: info.firstMessage, timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: id + " reply" }], stopReason: "stop", timestamp: 2 }],
      entryIds: ["u", "a"], thinkingLevel: "medium", model: null } } }));
    await page.route(`**/api/sessions/${id}/state`, route => route.fulfill({ json: { running: false } }));
    await page.route(`**/api/agent/${id}`, route => route.fulfill({ json: { running: false, success: true, data: [] } }));
  }
  await page.goto("/");
  await botRow(page, name).click();
  await expect(page.getByText("newest reply")).toBeVisible();
  await page.getByRole("button", { name: "Open Test pricing" }).click();
  await expect(page.getByText("worker reply")).toBeVisible();
  await page.getByRole("button", { name: "Back to " + name }).click();
  await expect(page.getByText("origin reply")).toBeVisible();
  await expect(page.locator(".bot-work-back:visible")).toHaveCount(0);
  await removeBot(page, bot.id);
});

test("finding a Bot's chat in its list leaves the list of the next project alone", async ({ page }, testInfo) => {
  const name = `Finder ${Date.now()}-${testInfo.workerIndex}`, bot = await makeBot(page, { name }), id = "bot-pi-chat";
  const chat = { id, path: `${bot.workspace}/x.jsonl`, cwd: bot.workspace, projectRoot: bot.workspace, created: "2026-02-01T00:00:00.000Z", modified: "2026-02-01T00:00:00.000Z", messageCount: 2, firstMessage: "Which release is next?" };
  await openProject(page, "/tmp", "Shared tmp");
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [chat], runningSessionIds: [] } }));
  await page.route(`**/api/sessions/${id}?*`, (route) => route.fulfill({ json: { sessionId: id, filePath: chat.path, info: chat, leafId: "a", tree: [], context: { messages: [{ role: "user", content: chat.firstMessage, timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: "The third." }], stopReason: "stop", timestamp: 2 }], entryIds: ["u", "a"], thinkingLevel: "medium", model: null } } }));
  await page.route(`**/api/sessions/${id}/state`, (route) => route.fulfill({ json: { running: false } }));
  await page.route(`**/api/agent/${id}`, (route) => route.fulfill({ json: { running: false, success: true, data: [] } }));
  await page.route("**/api/bots/chats?*", (route) => route.fulfill({ json: { chats: [{ engine: "pi", id, title: chat.firstMessage, updatedAt: chat.modified, state: "idle" }] } }));
  await page.goto("/");
  const modules = page.getByRole("navigation", { name: "Sidebar modules" });
  await modules.getByRole("button", { name: "Agents" }).click();
  await botRow(page, name).click();
  await expect(page.getByText("The third.")).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "Locate current session in list" }).click();
  await expect(page.locator(`[data-chat="${id}"]`)).toBeFocused();
  await page.getByRole("navigation", { name: "Project workspaces" }).getByRole("button", { name: /^Shared tmp/ }).first().click();
  await expect(modules).toBeVisible();
  await page.waitForTimeout(500);
  await expect(modules.getByRole("button", { name: "Agents" })).toHaveAttribute("aria-pressed", "true");
  await removeBot(page, bot.id);
});

test("what is written in a form of the settings is not lost without asking", async ({ page }, testInfo) => {
  const name = `Forms ${Date.now()}-${testInfo.workerIndex}`, bot = await makeBot(page, { name, grants: [{ projectRoot: "/tmp", label: "Shared tmp", access: "read", worktree: true }] });
  await page.goto("/");
  await settingsOf(page, name).click();
  const settings = page.getByRole("main", { name: `${name} settings` }), nav = settings.getByRole("navigation", { name: "Bot settings" });
  const asked: string[] = [];
  page.on("dialog", (dialog) => { asked.push(dialog.message()); void dialog.dismiss(); });
  const go = (label: string) => nav.getByRole("button", { name: new RegExp(`^${label}`) }).click();
  await go("Schedules");
  await settings.getByRole("button", { name: "New schedule" }).click();
  // Nothing is written yet.
  await expect(settings).not.toHaveAttribute("data-unsaved");
  await settings.getByLabel("Schedule title").fill("Morning check");
  await expect(settings).toHaveAttribute("data-unsaved");
  await go("Limits");
  await expect.poll(() => asked).toEqual(["You have changes that are not saved. Discard them?"]);
  await expect(settings.getByLabel("Schedule title")).toHaveValue("Morning check");
  await settings.getByRole("button", { name: "Cancel" }).click();
  await expect(settings).not.toHaveAttribute("data-unsaved");

  await go("Projects");
  await settings.getByText("Checks and services").click();
  await settings.getByRole("button", { name: "Add service" }).click();
  await settings.getByLabel("New service name").fill("api");
  await settings.getByRole("button", { name: "Back to chat" }).click();
  await expect.poll(() => asked.length).toBe(2);
  await expect(page.locator(".confirm-dialog")).toHaveCount(0);
  await expect(settings.getByLabel("New service name")).toHaveValue("api");
  await settings.getByLabel("New service command").fill("npm start");
  await settings.getByRole("button", { name: "Add this service" }).click();
  await expect(settings.getByLabel("Service name", { exact: true })).toHaveValue("api");
  await settings.getByRole("button", { name: "Back to chat" }).click();
  await expect(settings).toHaveCount(0);
  expect(asked).toHaveLength(2);
  await removeBot(page, bot.id);
});

test("a job handed over before the first message stays with that chat", async ({ page }, testInfo) => {
  const tag = `${Date.now()}-${testInfo.workerIndex}`, bot = await makeBot(page, { name: `Mall ${tag}`, handle: `mall-${tag}` }), id = "66666666-6666-4666-8666-666666666666";
  const handoffs: object[] = [];
  await page.route("**/api/bots", async (route) => {
    const body = route.request().method() === "PATCH" ? route.request().postDataJSON() : null;
    if (body?.action === "handoff") {
      expect(body.from).toEqual({ engine: "claude", cwd: "/tmp", sessionId: "", title: expect.any(String) });
      handoffs.push({ id: "h-1", botId: bot.id, from: body.from, text: body.text, chatId: null, engine: "pi", status: "running", createdAt: 1, endedAt: null });
    }
    return route.fulfill({ json: { ...(body && { id: "h-1" }), bots: [{ ...bot, handoffs }] } });
  });
  await fakeCodexStreams(page);
  await openProject(page, "/tmp", "Shared tmp");
  await page.route("**/api/claude/chat", (route) => route.fulfill({ status: 201, json: { sessionId: id } }));
  await page.route(`**/api/claude/chat/${id}?*`, (route) => route.fulfill({ json: { session: { id, title: null }, history: [], cursor: null, events: [], runtime: { runtimeId: "r1", running: true, model: null, launchModel: null, permissionMode: "default", process: true, requests: [] }, terminal: null } }));
  // Opening the project at the start shows its Pi tab.
  const opened = page.waitForResponse("**/api/cwd/validate");
  await page.goto("/");
  await (await opened).finished();
  await page.getByRole("navigation", { name: "Sidebar modules" }).getByRole("button", { name: "Agents" }).click();
  await page.getByRole("button", { name: "New Claude chat" }).click();
  const box = page.locator(".agent-chat .composer:visible textarea"), card = page.getByRole("region", { name: `Handed to Mall ${tag}` });
  // Escape puts the list away and keeps the text.
  await box.fill("@mall");
  await expect(page.getByRole("listbox", { name: "Bots and files" })).toBeVisible();
  await box.press("Escape");
  await expect(page.getByRole("listbox", { name: "Bots and files" })).toHaveCount(0);
  await box.fill(`@mall-${tag} check both sides`);
  await box.press("Enter");
  await expect(card).toBeVisible();
  await expect(box).toHaveValue("");
  await box.fill("explain the build");
  await box.press("Enter");
  await expect(page.getByRole("tab", { name: /explain the build/ })).toHaveCount(1);
  await expect(card).toBeVisible();
  await page.getByRole("button", { name: "New Claude chat" }).click();
  await expect(page.getByText("Claude Chat · New chat")).toBeVisible();
  await expect(card).toHaveCount(0);
  await page.getByRole("tab", { name: /explain the build/ }).click();
  await expect(card).toBeVisible();
  await removeBot(page, bot.id);
});

test("without a project a new Bot can still be made, on the agent's own default model", async ({ page }) => {
  await page.route("**/api/projects", (route) => route.request().method() === "GET" ? route.fulfill({ json: { id: "e2e", revision: 1, initialized: true, projects: [] } }) : route.continue());
  await page.goto("/");
  await page.getByRole("toolbar", { name: "Project actions" }).getByRole("button", { name: "New Bot" }).click();
  await page.getByRole("button", { name: /^Agent of the Bot: Pi/ }).click();
  const picker = page.getByRole("dialog", { name: "Agent of the Bot" });
  await expect(picker).toContainText("Its models can be chosen once the Bot is made.");
  await expect(picker).not.toContainText("Loading");
});
