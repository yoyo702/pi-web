import type { Locator, Page } from "@playwright/test";
import { makeBot, removeBot } from "./support/bots";
import { chatAction, deleteChat } from "./support/chat-list";
import type { BotView } from "@/lib/bot-types";
import { test, expect } from "./support/test";
import { fakeCodexStreams } from "./support/chat-streams";
import { createHub, project, startMachine } from "./support/hub";

// The real API over an isolated folder (TIANFORGE_BOTS_DIR in playwright.config.ts); work is mocked, so no model runs.
const work = (id: string, title: string, more: object) => ({ id, botId: "b", chatId: "c", title, prompt: "", projectRoot: "/tmp/api", projectLabel: "api", access: "write", engine: "pi",
  cwd: "/tmp/api", sessionId: `session-${id}`, createdAt: 1, startedAt: 1, endedAt: null, status: "running", ...more });

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  // Like the server, which refuses a list without a folder.
  await page.route("**/api/models*", (route) => new URL(route.request().url()).searchParams.get("cwd") ? route.fulfill({ json: { models: {}, modelList: [{ id: "fast", name: "Fast", provider: "test" }, { id: "deep", name: "Deep", provider: "test" }] } }) : route.fulfill({ status: 403, json: { error: "Access denied" } }));
  await page.route("**/api/codex/models?*", (route) => route.fulfill({ json: { result: { data: [{ id: "codex-large", displayName: "Codex Large" }] } } }));
  await page.route("**/api/claude/chat/commands?*", (route) => route.fulfill({ json: { commands: [], models: [{ id: "opus", label: "Opus", resolved: "claude-opus-test" }] } }));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/projects", (route) => route.request().method() === "GET" ? route.fulfill({ json: { id: "e2e", revision: 1, initialized: true, projects: [{ projectRoot: "/tmp", label: "Shared tmp" }] } }) : route.continue());
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
});

/** The rail, which is a menu on phones. */
const rail = (page: Page, isMobile: boolean) => page.getByRole(isMobile ? "menu" : "navigation", { name: "Project workspaces" });
const openRail = async (page: Page, isMobile: boolean) => { if (isMobile) await page.getByRole("button", { name: "Switch project" }).click(); };
const fits = (locator: Locator) => locator.evaluate((element) => element.scrollWidth <= element.clientWidth);
/** Both start and end at the same place, once the panel beside them has opened. */
const level = (above: Locator, below: Locator) => expect(async () => {
  const [a, b] = await Promise.all([above.boundingBox(), below.boundingBox()]);
  expect(Math.abs(a!.x - b!.x)).toBeLessThan(2);
  expect(Math.abs(a!.x + a!.width - b!.x - b!.width)).toBeLessThan(2);
}).toPass();

test("a Bot is created on a page of its own and set up page by page", async ({ page, isMobile }, testInfo) => {
  test.setTimeout(90_000);
  // Desktop and phone share the server and its folder.
  const tag = `${Date.now()}-${testInfo.workerIndex}`, name = `Release lead ${tag}`, handle = `lead-${tag}`;
  await page.goto("/");
  await openRail(page, isMobile);
  await page.getByRole("toolbar", { name: "Project actions" }).getByRole("button", { name: "New Bot" }).click();
  const fresh = page.getByRole("main", { name: "New Bot" });
  await fresh.getByRole("button", { name: "Project lead" }).click();
  await expect(fresh.getByLabel("Name", { exact: true })).not.toHaveValue("");
  await fresh.getByLabel("Name", { exact: true }).fill(name);
  await expect(fresh.getByLabel("Handle")).toHaveValue(/^release-lead-/);
  await fresh.getByLabel("Handle").fill(handle);
  await fresh.getByLabel("Role", { exact: true }).fill("Keep both sides working together.");
  await fresh.getByLabel("Add project", { exact: true }).selectOption({ label: "Shared tmp" });
  await fresh.getByLabel("Access to Shared tmp").selectOption("read");
  await page.screenshot({ path: testInfo.outputPath("bot-new.png") });
  // Leaving asks first.
  page.once("dialog", (dialog) => void dialog.dismiss());
  await fresh.getByRole("button", { name: "Back" }).click();
  await fresh.getByRole("button", { name: "Create Bot" }).click();
  await expect(fresh).toHaveCount(0);
  // It opens in an empty chat, with its panel beside it on desktop.
  await expect(page.getByRole("region", { name: `${name} panel` })).toBeVisible({ visible: !isMobile, timeout: 20_000 });
  const read = async (): Promise<BotView> => (await (await page.request.get("/api/bots")).json()).bots.find((item: { name: string }) => item.name === name);
  const { id } = await read();

  await openRail(page, isMobile);
  await rail(page, isMobile).getByRole("button", { name: `Settings of ${name}` }).click();
  const settings = page.getByRole("main", { name: `${name} settings` }), nav = settings.getByRole("navigation", { name: "Bot settings" });
  const go = async (label: string) => { await nav.getByRole("button", { name: new RegExp(`^${label}`) }).click(); await expect(settings.getByRole("heading", { level: 1, name: label })).toBeVisible(); };
  await expect(settings.getByRole("heading", { level: 1, name: "Identity" })).toBeVisible();

  // Agent, model and effort are one control; what is chosen is saved at once.
  await go("Agent");
  await settings.getByRole("button", { name: /^Agent of the Bot: Pi/ }).click();
  const picker = page.getByRole("dialog", { name: "Agent of the Bot" });
  await expect(picker.getByRole("option", { name: "Deep" })).toBeVisible();
  await picker.getByRole("tab", { name: "Claude" }).click();
  await picker.getByRole("option", { name: /^Opus/ }).click();
  await picker.getByRole("radio", { name: "High", exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath("bot-agent.png") });
  await page.keyboard.press("Escape");
  await expect(settings.getByRole("button", { name: "Agent of the Bot: Claude, Opus, High" })).toBeVisible();
  await expect.poll(async () => (await read()).agent).toEqual({ engine: "claude", model: { provider: "", modelId: "opus" }, effort: "high" });

  // Code, documents and reviews each go to an agent and model of their own.
  await go("Kinds of work");
  const give = async (kind: string, tab: string, option: string) => {
    await settings.getByRole("button", { name: new RegExp(`^Who does ${kind}`) }).click();
    const choice = page.getByRole("dialog", { name: `Who does ${kind}` });
    await choice.getByRole("tab", { name: tab }).click();
    await choice.getByRole("option", { name: option }).click();
    await page.keyboard.press("Escape");
    await expect(choice).toHaveCount(0);
  };
  await give("写文档", "Pi", "Fast");
  await give("代码审查", "Codex", "Codex Large");
  await settings.getByRole("button", { name: "Add a kind" }).click();
  await settings.getByLabel("Name of New kind").fill("Tests");
  await settings.getByLabel("Name of New kind").press("Enter");
  await settings.getByLabel("When to use Tests").fill("Only tests are missing");
  await settings.getByLabel("When to use Tests").press("Enter");
  await expect.poll(async () => (await read()).workers.map(({ name: kind, use, engine, model }) => [kind, engine, model?.modelId ?? null, kind === "Tests" ? use : ""])).toEqual([
    ["写代码", "pi", null, ""], ["写文档", "pi", "fast", ""], ["代码审查", "codex", "codex-large", ""], ["Tests", "pi", null, "Only tests are missing"]]);

  await go("Projects");
  await settings.getByText("Checks and services").click();
  await settings.getByLabel("Checks of Shared tmp").fill("npm run typecheck\nnpm test");
  await settings.getByLabel("Checks of Shared tmp").blur();
  await settings.getByRole("button", { name: "Add service" }).click();
  await settings.getByLabel("New service name").fill("api");
  await settings.getByLabel("New service command").fill("npm start");
  await settings.getByLabel("New service address").fill("http://127.0.0.1:4000");
  await settings.getByRole("button", { name: "Add this service" }).click();
  await expect.poll(async () => (await read()).grants).toMatchObject([{ projectRoot: "/tmp", access: "read", checks: ["npm run typecheck", "npm test"], services: [{ name: "api", command: "npm start", url: "http://127.0.0.1:4000" }] }]);

  await go("Memory");
  await settings.getByRole("button", { name: "Note something" }).click();
  await settings.getByLabel("Title").fill("Release notes are in Chinese");
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await settings.getByText("Release notes are in Chinese").click();
  await settings.getByRole("button", { name: "Edit" }).click();
  await settings.getByLabel("Details").fill("One section per project");
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await read()).memories.map((memory) => [memory.title, memory.body])).toEqual([["Release notes are in Chinese", "One section per project"]]);

  await go("Schedules");
  await settings.getByRole("button", { name: "New schedule" }).click();
  await settings.getByLabel("Schedule title").fill("Morning check");
  await settings.getByLabel("Schedule message").fill("Look at both projects");
  await settings.getByLabel("Repeat").selectOption("weekly");
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await expect(settings.getByRole("switch", { name: "Morning check on" })).toHaveAttribute("aria-checked", "true");
  expect(Date.parse((await read()).schedules[0].nextAt!)).toBeGreaterThan(Date.now());

  await go("Notifications");
  await settings.getByRole("switch", { name: "When a job is done" }).click();
  await expect.poll(async () => (await read()).notify).toEqual({ waiting: true, done: false });
  await go("Limits");
  await settings.getByLabel("Work at once").fill("999");
  await settings.getByLabel("Work at once").press("Enter");
  await expect(settings.getByLabel("Work at once")).not.toHaveValue("999");

  for (const label of ["Identity", "Agent", "Kinds of work", "Projects", "Memory", "Schedules", "Notifications", "Limits", "Pause and delete"]) {
    await go(label);
    expect(await fits(settings.locator(".bot-page-scroll")), label).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`bot-page-${label}.png`) });
  }

  // A half-written role is not lost without asking.
  await go("Identity");
  await settings.getByLabel("Role", { exact: true }).fill("Changed");
  page.once("dialog", (dialog) => void dialog.dismiss());
  await settings.getByRole("button", { name: "Back to chat" }).click();
  await expect(settings.getByLabel("Role", { exact: true })).toHaveValue("Changed");
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await read()).role).toBe("Changed");
  // A handle belongs to one Bot.
  const other = await makeBot(page, { name: `Other ${tag}`, handle: `other-${tag}` });
  await settings.getByLabel("Handle").fill(other.handle);
  await settings.getByLabel("Handle").press("Enter");
  await expect(settings.getByRole("alert")).toBeVisible();
  await expect(settings.getByLabel("Handle")).toHaveValue(handle);
  await removeBot(page, other.id);

  await go("Pause and delete");
  page.once("dialog", (dialog) => void dialog.accept());
  await settings.getByRole("button", { name: "Delete…" }).click();
  await expect(settings).toHaveCount(0);
  expect(await read()).toBeUndefined();
  await removeBot(page, id);
});

test("beside a Bot's chats are its work, what it noted and its files", async ({ page, isMobile }, testInfo) => {
  test.setTimeout(90_000);
  const name = `Shop lead ${Date.now()}-${testInfo.workerIndex}`;
  const bot = await makeBot(page, { name, role: "Lead." });
  const works = [
    work("run", "Look around", { status: "running", access: "read" }),
    work("change", "Add the refund field to the order API", { status: "done", endedAt: Date.now(), worktree: { path: "/tmp/wt", branch: "bot/x", base: "main", baseSha: "a", repoRoot: "/tmp/api" }, change: { files: 3, added: 20, removed: 4 }, checks: [{ command: "npm run typecheck", ok: true, seconds: 3 }, { command: "npm test", ok: false, seconds: 9, output: "1 test failed: refund" }] }),
    work("ask", "Install the client", { status: "waiting_user", engine: "codex", ask: { id: "7", text: "Command: npm install left-pad", answerable: true } }),
    work("fine", "Read the docs", { status: "done", endedAt: 2 }),
    work("broken", "Update the page", { status: "failed", endedAt: Date.now(), error: "The model request failed", worktree: { path: "/tmp/wt2", branch: "bot/y", base: "main", baseSha: "a", repoRoot: "/tmp/api" } }),
  ];
  const actions: unknown[] = [];
  await page.route("**/api/bots", async (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      actions.push(body);
      if (body.action === "merge-work") return route.fulfill({ status: 409, json: { error: "main has uncommitted changes" } });
      if (body.action === "answer-work") Object.assign(works.find((item) => item.id === "ask")!, { status: "running", ask: undefined });
      if (body.action === "stop-work") Object.assign(works[0], { status: "stopped", endedAt: Date.now() });
    }
    return route.fulfill({ json: { bots: [{ ...bot, works, memories: [{ id: "m-1", title: "Notes are in Chinese", body: "By project", updatedAt: 1 }] }] } });
  });
  await page.route("**/api/bots/chats?*", (route) => route.fulfill({ json: { chats: [] } }));
  await page.goto("/");

  // It has a place of its own: neither a project nor a member of a group.
  const list = rail(page, isMobile), row = list.getByRole("region", { name: "Bots" }).getByRole("button", { name: new RegExp(`^${name}\\.`) });
  await openRail(page, isMobile);
  await expect(list.getByText(name)).toHaveCount(1);
  await row.click();
  const strip = page.getByRole("region", { name: `${name} state` }), panel = page.getByRole("region", { name: `${name} panel` });
  await expect(strip).toContainText("1 needs you · 1 running · 1 to merge");
  await level(strip, page.locator(".composer-box:visible"));
  // What waits can be answered in the chat; phones open the panel from there.
  await expect(strip).toContainText("npm install left-pad");
  if (isMobile) { await expect(panel).toBeHidden(); await strip.getByRole("button", { name: /1 needs you/ }).click(); }
  await expect(panel.getByRole("group", { name: "Waits for you" })).toContainText("Install the client");
  await expect(panel.getByRole("group", { name: "To merge" })).toContainText("3 files +20 −4");
  await expect(panel.getByRole("group", { name: "To merge" })).toContainText("✓ npm run typecheck");
  await expect(panel.getByRole("group", { name: "Working" })).toContainText("Look around");
  await expect(panel.getByRole("group", { name: "Not done" })).toContainText("The model request failed");
  // Its worktree is still there, although nothing waits to be merged.
  await expect(panel.getByRole("button", { name: "Discard Update the page" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Merge Update the page" })).toHaveCount(0);
  await expect(panel).not.toContainText("Read the docs");
  expect(await fits(panel.locator(".bot-side-body"))).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("bot-panel.png") });

  await panel.getByText("✕ npm test").click();
  await expect(panel).toContainText("1 test failed: refund");
  await panel.getByRole("button", { name: "Show 1 earlier" }).click();
  await expect(panel).toContainText("Read the docs");
  await panel.getByRole("button", { name: "Allow for Install the client" }).click();
  await expect(panel).not.toContainText("npm install left-pad");
  await panel.getByRole("button", { name: "Stop Look around" }).click();
  page.once("dialog", (dialog) => { expect(dialog.message()).toContain("into main of api"); expect(dialog.message()).toContain("“npm test” FAILED"); void dialog.accept(); });
  await panel.getByRole("button", { name: /^Merge/ }).click();
  await expect(panel.getByRole("alert")).toHaveText("main has uncommitted changes");
  expect(actions).toEqual([{ action: "answer-work", id: bot.id, workId: "ask", askId: "7", allow: true }, { action: "stop-work", id: bot.id, workId: "run" }, { action: "merge-work", id: bot.id, workId: "change", endedAt: expect.any(Number) }]);

  await panel.getByRole("tab", { name: "Memory 1" }).click();
  await panel.getByText("Notes are in Chinese").click();
  await expect(panel.getByText("By project")).toBeVisible();
  await panel.getByRole("tab", { name: "Files" }).click();
  await expect(panel).toContainText("No files yet", { timeout: 20_000 });
  await expect(panel).toContainText(bot.workspace);
  await page.getByRole("button", { name: "Hide Bot panel" }).click();
  await expect(panel).toBeHidden();

  // Its column holds its chats and nothing of a project.
  await openRail(page, isMobile);
  await expect(row).toHaveAttribute("aria-current", "page");
  await expect(list.getByText("workspace", { exact: true })).toHaveCount(0);
  expect(JSON.stringify((await (await page.request.get("/api/projects")).json()).projects)).not.toContain(bot.workspace);
  if (isMobile) { await page.keyboard.press("Escape"); await page.getByRole("button", { name: "Show sidebar" }).click(); }
  const column = page.locator(".sidebar-container");
  await expect(column.locator(".bot-chats")).toContainText(`@${bot.handle}`);
  await expect(column.getByRole("button", { name: "New chat" })).toBeVisible();
  await expect(column.getByRole("navigation", { name: "Sidebar modules" })).toHaveCount(0);
  await expect(column.getByText("Explorer", { exact: true })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("bot-column.png") });
  await removeBot(page, bot.id);
});

test("projects of other machines are chosen by machine, and their work says when it cannot be reached", async ({ page, isMobile }, testInfo) => {
  test.setTimeout(90_000);
  test.skip(isMobile, "the same page and panel");
  const name = `Far lead ${Date.now()}-${testInfo.workerIndex}`, bot = await makeBot(page, { name });
  const lab = { id: "lab-1", name: "lab" }, far = { projectRoot: "/srv/shop", projectLabel: "lab/shop", machine: { ...lab, offline: true } };
  const works = [work("wait", "Add prices", { ...far, status: "queued", sessionId: null, startedAt: null }), work("away", "Check the shop", { ...far, status: "done", endedAt: Date.now(), dispatched: true })];
  let grants: object[] = [];
  await page.route("**/api/bots/machines", (route) => route.fulfill({ json: { machines: [{ ...lab, state: "online", projects: [{ projectRoot: "/srv/shop", label: "shop" }] }, { id: "old-1", name: "old", state: "too_old", projects: [{ projectRoot: "/srv/x", label: "x" }] }] } }));
  await page.route("**/api/bots", async (route) => {
    if (route.request().method() === "PATCH") grants = route.request().postDataJSON().bot.grants;
    return route.fulfill({ json: { bots: [{ ...bot, grants, works }] } });
  });
  await page.route("**/api/bots/chats?*", (route) => route.fulfill({ json: { chats: [] } }));
  await page.goto("/");
  await openRail(page, isMobile);
  await rail(page, isMobile).getByRole("region", { name: "Bots" }).getByRole("button", { name: new RegExp(`^${name}\\.`) }).click();
  const panel = page.getByRole("region", { name: `${name} panel` });
  await expect(panel.getByRole("group", { name: "Queued" })).toContainText("lab/shop · waits for lab");
  await expect(panel.getByRole("group", { name: "Today" })).toContainText("lab is offline");
  await expect(panel.getByRole("button", { name: "Open Check the shop" })).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath("bot-far.png") });
  await panel.getByRole("button", { name: `Settings of ${name}` }).click();
  const settings = page.getByRole("main", { name });
  await settings.getByRole("button", { name: /^Projects/ }).click();
  const add = settings.getByLabel("Add project", { exact: true });
  await expect(add.locator("optgroup")).toHaveCount(3);
  await expect(add.locator('optgroup[label="old (needs an update)"]')).toHaveCount(1);
  await add.selectOption({ label: "shop" });
  await expect(settings.getByLabel("Access to lab/shop")).toBeVisible();
  expect(grants).toEqual([{ machine: lab, projectRoot: "/srv/shop", label: "shop", access: "write", worktree: true }]);
  await expect(add.locator('optgroup[label="lab"]')).toHaveCount(0);
  await removeBot(page, bot.id);
});

test("a Bot on Claude opens its chats there and starts new ones with its model", async ({ page, isMobile }, testInfo) => {
  test.setTimeout(90_000);
  const name = `Claude lead ${Date.now()}-${testInfo.workerIndex}`, id = "0a0b0c0d-1111-4222-8333-444455556666";
  const bot = await makeBot(page, { name, agent: { engine: "claude", model: { provider: "", modelId: "opus" }, effort: "" } });
  // Paused, so that its state shows above the message box.
  await page.request.patch("/api/bots", { data: { action: "pause", id: bot.id } });
  let archived: object[] = [], renamed: unknown;
  await page.route(`**/api/claude/sessions/${id}/rename`, (route) => { renamed = route.request().postDataJSON(); chats[0].title = "Callback"; return route.fulfill({ json: { session: {} } }); });
  let chats = [{ engine: "claude", id, title: "Is the callback idempotent?", updatedAt: "2026-02-01T00:00:00.000Z", state: "idle" }];
  await page.route("**/api/bots/chats?*", (route) => route.fulfill({ json: { chats: route.request().url().includes("archived=1") ? archived : chats } }));
  await page.route(`**/api/claude/sessions/${id}/archive`, (route) => { archived = chats; chats = []; return route.fulfill({ json: { session: {} } }); });
  await page.route(`**/api/claude/sessions/${id}/unarchive`, (route) => { chats = archived as typeof chats; archived = []; return route.fulfill({ json: { session: {} } }); });
  await page.route(`**/api/claude/chat/${id}?*`, (route) => route.fulfill({ json: { session: { sessionId: id, name: "Is the callback idempotent?", cwd: bot.workspace, created: true }, history: [{ type: "user", uuid: "u1", message: { role: "user", content: "Is the callback idempotent?" } }, { type: "assistant", uuid: "a1", message: { id: "m", role: "assistant", content: [{ type: "text", text: "Not yet." }] } }], nextCursor: null, runtime: null, terminal: null } }));
  await fakeCodexStreams(page);
  await page.route(`**/api/claude/sessions/${id}/delete`, (route) => { chats = []; return route.fulfill({ json: { success: true } }); });
  await page.goto("/");
  await openRail(page, isMobile);
  await rail(page, isMobile).getByRole("region", { name: "Bots" }).getByRole("button", { name: new RegExp(`^${name}\\.`) }).click();
  await expect(page.getByText("Not yet.")).toBeVisible({ timeout: 20_000 });
  await level(page.getByRole("region", { name: `${name} state` }), page.locator(".composer-box:visible"));
  await page.screenshot({ path: testInfo.outputPath("bot-claude.png") });
  const column = page.locator(".sidebar-container"), openColumn = async () => { if (isMobile) await page.getByRole("button", { name: "Show sidebar" }).click(); };
  await openColumn();
  const chatRow = column.locator(`[data-chat="${id}"]`);
  await expect(chatRow).toHaveAttribute("aria-current", "true");
  // The line that names the chat finds it in the list, also when the list is hidden.
  if (isMobile) await page.locator(".sidebar-overlay-backdrop").click({ position: { x: page.viewportSize()!.width - 8, y: 300 } });
  else await page.getByRole("button", { name: "Hide sidebar", exact: true }).click();
  await page.getByRole("button", { name: "Locate current session in list" }).click();
  await expect(chatRow).toBeFocused();
  await column.getByRole("button", { name: "New chat" }).click();
  await expect(page.getByText("Claude Chat · New chat")).toBeVisible();
  await expect(page.locator(".agent-chat .composer:visible").getByRole("button", { name: /Opus/ })).toBeVisible();
  await openColumn();
  // Put away, found again, and brought back.
  const manage = (action: string) => chatAction(page, "Is the callback idempotent?", action, column);
  await manage("Rename");
  await column.getByLabel("New name of Is the callback idempotent?").fill("Callback");
  await column.getByLabel("New name of Is the callback idempotent?").press("Enter");
  await expect(chatRow).toContainText("Callback");
  chats[0].title = "Is the callback idempotent?";
  expect(renamed).toEqual({ cwd: bot.workspace, name: "Callback" });
  await column.getByRole("button", { name: "Archived", exact: true }).click();
  await column.getByRole("button", { name: "Active", exact: true }).click();
  await manage("Archive");
  await expect(column).toContainText("No chats yet");
  await column.getByRole("button", { name: "Archived", exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath("bot-archived.png") });
  await manage("Restore");
  await expect(column).toContainText("Nothing archived.");
  await column.getByRole("button", { name: "Active", exact: true }).click();
  await deleteChat(page, "Is the callback idempotent?", column);
  await expect(column).toContainText("No chats yet");
  await removeBot(page, bot.id);
});

test("Bots are put in order by dragging them, or from their settings", async ({ page, isMobile }, testInfo) => {
  test.setTimeout(90_000);
  const tag = `${Date.now()}-${testInfo.workerIndex}`, made = [await makeBot(page, { name: `A ${tag}` }), await makeBot(page, { name: `B ${tag}` }), await makeBot(page, { name: `C ${tag}` })];
  const order = async () => (await (await page.request.get("/api/bots")).json()).bots.map((bot: BotView) => bot.name).filter((name: string) => name.endsWith(tag)).map((name: string) => name[0]).join("");
  expect(await order()).toBe("ABC");
  await page.goto("/");
  const section = rail(page, isMobile).getByRole("region", { name: "Bots" }), row = (letter: string) => section.locator(".project-rail-tab").filter({ hasText: `${letter} ${tag}` });
  if (!isMobile) {
    // Bots of other tests come and go while this drags.
    const drag = (from: string, to: string, bottom: boolean, expected: string) => expect(async () => {
      if (await order() === expected) return;
      await row(from).dragTo(row(to), { targetPosition: { x: 40, y: bottom ? (await row(to).boundingBox())!.height - 4 : 4 } });
      await expect.poll(order, { timeout: 1500 }).toBe(expected);
    }).toPass({ timeout: 20_000 });
    await drag("C", "A", false, "CAB");
    await drag("C", "B", true, "ABC");
  }
  await openRail(page, isMobile);
  await row("B").getByRole("button", { name: `Settings of B ${tag}` }).click();
  const settings = page.getByRole("main", { name: `B ${tag} settings` });
  // Whoever is before it, also a Bot of another test.
  const all = async (): Promise<string[]> => (await (await page.request.get("/api/bots")).json()).bots.map((bot: BotView) => bot.id);
  const before = await all(), above = before[before.indexOf(made[1].id) - 1];
  await settings.getByRole("button", { name: "Move up" }).click();
  await expect.poll(async () => { const now = await all(); return !now.includes(above) || now.indexOf(made[1].id) < now.indexOf(above); }).toBe(true);
  for (const bot of made) await removeBot(page, bot.id);
});

test("@handle in any chat hands a job to a Bot, and its result comes back there", async ({ page }, testInfo) => {
  const tag = `${Date.now()}-${testInfo.workerIndex}`, handle = `mall-${tag}`;
  const bot = await makeBot(page, { name: `Mall ${tag}`, handle });
  const handoffs: object[] = [], sent: { action: string; text?: string; from?: { cwd: string; engine: string } }[] = [];
  await page.route("**/api/bots", async (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      sent.push(body);
      if (body.action === "handoff") handoffs.push({ id: "h-1", botId: bot.id, from: body.from, text: body.text, chatId: null, engine: "pi", status: "done", result: "Both **fields** are there.", createdAt: 1, endedAt: 2 });
      if (body.action === "dismiss-handoff") handoffs.length = 0;
    }
    return route.fulfill({ json: { ...(route.request().method() === "PATCH" && { id: "h-1" }), bots: [{ ...bot, handoffs }] } });
  });
  await page.addInitScript(() => localStorage.setItem("pi-web:project-workspaces:v1", JSON.stringify({ activeId: "/tmp", workspaces: [{ id: "/tmp", projectRoot: "/tmp", cwd: "/tmp", label: "Shared tmp", sessionId: null, lastActive: 1 }] })));
  const prompts: string[] = [];
  await page.route("**/api/agent/new", (route) => { prompts.push(route.request().postData() ?? ""); return route.fulfill({ status: 500, json: { error: "No prompt belongs here" } }); });
  await page.goto("/");
  const input = page.getByRole("textbox", { name: /^Message…/ });
  await input.fill("@mall");
  await expect(page.getByRole("listbox", { name: "Bots and files" }).getByRole("option", { name: new RegExp(`Mall ${tag}`) })).toHaveAttribute("aria-selected", "true");
  await input.press("Enter");
  await expect(input).toHaveValue(`@${handle} `);
  await expect(page.getByText(`Goes to Mall ${tag}, not to this chat.`)).toBeVisible();
  await input.press("Enter");
  await expect(page.locator(".bot-mention-note.is-error")).toContainText("Write what");
  await input.fill(`@${handle} check both fields`);
  await page.screenshot({ path: testInfo.outputPath("bot-mention.png") });
  await input.press("Enter");
  await expect(input).toHaveValue("");
  const card = page.getByRole("region", { name: `Handed to Mall ${tag}` });
  await expect(card).toContainText("Handed back");
  await card.getByRole("button", { name: /check both fields/ }).click();
  await expect(card.getByText("fields", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("bot-handed.png") });
  await card.getByRole("button", { name: "Put in the message box" }).click();
  await expect(input).toHaveValue(/Both \*\*fields\*\* are there/);
  await card.getByRole("button", { name: "Dismiss" }).click();
  await expect(card).toHaveCount(0);
  expect(sent.map(({ action, text, from }) => [action, text, from?.engine])).toEqual([["handoff", "check both fields", "pi"], ["dismiss-handoff", undefined, undefined]]);
  expect(prompts).toEqual([]);
  await removeBot(page, bot.id);
});

test("in the Hub, Bots are apart from the projects of all machines and open in their latest chat", async ({ page, isMobile }, testInfo) => {
  test.skip(isMobile, "One hub; the phone's panel is checked at the end");
  test.setTimeout(150_000);
  const port = Number(process.env.PI_WEB_E2E_PORT ?? "30142") + 395;
  const folder = "/home/me/.tianforge/bots/lead-0a1b2c/workspace";
  const machine = await startMachine({});
  const hub = createHub(port, port + 1, [{ name: "dev1", address: machine.address }], ".next-hub-real/bots", "hub");
  const answer = (path: string, body: unknown) => machine.route(path, (_, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); });
  try {
    const chat = (id: string, name: string, modified: string) => ({ id, cwd: folder, projectRoot: folder, name, path: `${folder}/${id}.jsonl`, messageCount: 2, firstMessage: name, created: "2026-01-01", modified });
    const sessions = [chat("old", "Old chat", "2026-01-01"), chat("latest", "Latest chat", "2026-02-01")];
    machine.setSummary({ projects: [project("/srv/api", "api")], bots: [{ projectRoot: folder, label: "Lead", state: "approval", text: "1 needs you" }] });
    for (const path of ["/api/agent/running/events", "/api/agent/latest/events"]) machine.route(path, (_, res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write(path.includes("running") ? `data: ${JSON.stringify({ type: "bots", revision: "1" })}\n\n` : ": connected\n\n"); });
    answer("/api/bots", { bots: [{ id: "lead-0a1b2c", name: "Lead", workspace: folder, description: "", paused: false, handle: "lead", avatar: { text: "", color: "#3b82f6" }, agent: { engine: "pi", model: null, effort: "" }, notify: { waiting: true, done: true }, workers: [], grants: [], works: [], memories: [], schedules: [], limits: {} }] });
    answer("/api/bots/chats", { chats: sessions.map(({ id, name, modified }) => ({ engine: "pi", id, title: name, updatedAt: modified, state: "idle" })).reverse() });
    answer("/api/projects", { id: "catalog", revision: 1, projects: [{ projectRoot: "/srv/api", label: "api" }] });
    answer("/api/project-groups", { groups: [] });
    answer("/api/favorites", { favorites: [] });
    answer("/api/favorites/projects", { projects: [] });
    answer("/api/sessions", { sessions, runningSessionIds: [] });
    answer("/api/sessions/latest", { sessionId: "latest", info: sessions[1], filePath: sessions[1].path, tree: [], leafId: "tip", context: { messages: [
      { role: "user", content: "【Bot 回报】派出去的活有结果了：\n\n## [w-0a1b2c3d] Add the refund field · api · 完成\n它的报告：\nAll done", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "Both sides agree." }], timestamp: 2, stopReason: "stop" }],
      entryIds: ["user", "tip"], model: null, thinkingLevel: "medium" } });
    answer("/api/sessions/latest/state", { running: false });
    answer("/api/agent/latest", { success: true, data: [] });
    answer("/api/models", { modelList: [], models: {} });
    for (const kind of ["codex", "claude"]) answer(`/api/${kind}/sessions`, { sessions: [] });
    machine.route("/api/cwd/validate", (req, res) => { let body = ""; req.on("data", (chunk) => { body += chunk; }).on("end", () => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ success: true, cwd: JSON.parse(body).cwd })); }); });
    await hub.start();
    await hub.signIn(page.request);
    await page.goto(`${hub.url}/hub`);

    const rail = page.getByRole("navigation", { name: "Project workspaces" });
    const row = rail.getByRole("region", { name: "Bots" }).getByRole("button", { name: "dev1 · Lead. 1 needs you" });
    await expect(row).toBeVisible({ timeout: 60_000 });
    await expect(rail.getByText("api", { exact: true })).toBeVisible();
    await expect(rail.getByText("Lead", { exact: true })).toHaveCount(1);
    await row.click();
    await expect(row).toHaveAttribute("aria-current", "page");
    const report = page.locator(".bot-message");
    await expect(report).toContainText("Results", { timeout: 30_000 });
    await expect(report).toContainText("Add the refund field · api · 完成");
    await expect(report.getByText("All done")).toBeHidden();
    await expect(page.locator(".bot-chats-who")).toContainText("Lead");
    await page.screenshot({ path: testInfo.outputPath("hub-bots.png") });
    await report.locator("summary").click();
    await expect(report.getByText("All done")).toBeVisible();

    await page.setViewportSize({ width: 390, height: 812 });
    await page.getByRole("button", { name: "Switch project", exact: true }).click();
    const panel = page.getByRole("dialog", { name: "Projects and machines" });
    await expect(panel.getByRole("list", { name: "Bots" }).getByRole("button", { name: "dev1 · Lead. 1 needs you" })).toHaveAttribute("aria-current", "page");
    await expect(panel.getByRole("list", { name: "Projects" })).not.toContainText("Lead");
    await page.screenshot({ path: testInfo.outputPath("hub-bots-phone.png") });
  } finally {
    await hub.stop();
    await machine.close();
  }
});

test("without a Bot the rail and Settings lead to the first one, and Settings list those there are", async ({ page, isMobile }, testInfo) => {
  let bots: object[] = [];
  await page.route("**/api/bots", (route) => route.request().method() === "GET" ? route.fulfill({ json: { bots } }) : route.continue());
  await page.goto("/");
  await openRail(page, isMobile);
  await page.screenshot({ path: testInfo.outputPath("none.png") });
  await rail(page, isMobile).getByRole("region", { name: "Bots" }).getByRole("button", { name: "New Bot" }).click();
  const fresh = page.getByRole("main", { name: "New Bot" });
  await expect(fresh).toBeVisible();

  bots = [{ id: "keeper", name: "Keeper", handle: "keeper", description: "Looks after the shop", avatar: { text: "", color: "#c2410c" }, workspace: "/nowhere/bots/keeper/workspace", agent: { engine: "pi", effort: "" }, workers: [], grants: [], schedules: [], works: [], notify: { waiting: true, done: true }, limits: {}, approvals: "ask", paused: false }];
  await page.goto("/");
  if (isMobile) {
    await page.getByRole("button", { name: "Show sidebar" }).click();
    await page.getByRole("button", { name: "TianForge app menu" }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
  } else await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Bots" }).click();
  await expect(settings.getByRole("button", { name: /Keeper/ })).toContainText("Looks after the shop");
  await page.screenshot({ path: testInfo.outputPath("settings.png") });
  await settings.getByRole("button", { name: /New Bot/ }).click();
  await expect(settings).toHaveCount(0);
  await expect(fresh).toBeVisible();
});
