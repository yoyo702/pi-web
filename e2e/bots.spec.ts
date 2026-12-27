import { test, expect } from "./support/test";
import { createHub, project, startMachine } from "./support/hub";

// The real API over an isolated folder (TIANFORGE_BOTS_DIR in playwright.config.ts); work is mocked, so no model runs.
const work = (id: string, title: string, more: object) => ({ id, botId: "b", chatId: "c", title, prompt: "", projectRoot: "/tmp/api", projectLabel: "api", access: "write", engine: "pi",
  cwd: "/tmp/api", sessionId: `session-${id}`, createdAt: 1, startedAt: 1, endedAt: null, status: "running", ...more });

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/models*", (route) => route.fulfill({ json: { models: {}, modelList: [{ id: "fast", name: "Fast", provider: "test" }] } }));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/projects", (route) => route.request().method() === "GET" ? route.fulfill({ json: { id: "e2e", revision: 1, initialized: true, projects: [{ projectRoot: "/tmp", label: "Shared tmp" }] } }) : route.continue());
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
});

test("a Bot is created, opened with its work above the composer, and edited", async ({ page, isMobile }, testInfo) => {
  // Desktop and phone share the server and its folder.
  const name = `Release lead ${Date.now()}-${testInfo.workerIndex}`;
  await page.goto("/");
  if (isMobile) await page.getByRole("button", { name: "Switch project" }).click();
  await page.getByRole("toolbar", { name: "Project actions" }).getByRole("button", { name: "Bots" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "New Bot" }).click();
  await settings.getByLabel("Name", { exact: true }).fill(name);
  await settings.getByLabel("Role", { exact: true }).fill("Keep both sides working together.");
  await settings.getByLabel("Add project", { exact: true }).selectOption({ label: "Shared tmp" });
  await settings.getByLabel("Access to Shared tmp").selectOption("read");
  await settings.getByText(/^Checks and services/).click();
  await settings.getByLabel("Checks of Shared tmp").fill("npm run typecheck\nnpm test");
  await settings.getByRole("button", { name: "Add service" }).click();
  await settings.getByLabel("Service name").fill("api");
  await settings.getByLabel("Service command").fill("npm start");
  await settings.getByLabel("Service address").fill("http://127.0.0.1:4000");
  await settings.getByLabel("Pi model").selectOption({ label: "Fast · test" });
  await settings.getByLabel("Agent", { exact: true }).selectOption("claude");
  await settings.getByRole("button", { name: "Add schedule" }).click();
  await settings.getByLabel("Schedule title").fill("Morning check");
  await settings.getByLabel("Schedule message").fill("Look at both projects");
  await settings.getByLabel("Repeat").selectOption("weekly");
  await page.screenshot({ path: testInfo.outputPath("bot-editor.png") });
  expect(await settings.locator(".bot-editor").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await settings.getByRole("button", { name: "Create Bot" }).click();
  await expect(settings.getByText(name)).toBeVisible();

  const { bots } = await (await page.request.get("/api/bots")).json();
  const bot = bots.find((item: { name: string }) => item.name === name);
  expect(bot).toMatchObject({ role: "Keep both sides working together.", engine: "claude", approvals: "ask", workerModel: { provider: "test", modelId: "fast" },
    grants: [{ projectRoot: "/tmp", access: "read", checks: ["npm run typecheck", "npm test"], services: [{ name: "api", command: "npm start", url: "http://127.0.0.1:4000" }] }],
    schedules: [{ title: "Morning check", enabled: true, timing: { kind: "weekly", time: "09:00", weekday: 1 } }] });
  expect(Date.parse(bot.schedules[0].nextAt)).toBeGreaterThan(Date.now());

  // From here on the list carries work.
  const works = [
    work("run", "Look around", { status: "running", access: "read" }),
    work("change", "Add the refund field to the order API", { status: "done", endedAt: 2, worktree: { path: "/tmp/wt", branch: "bot/x", base: "main", baseSha: "a", repoRoot: "/tmp/api" }, change: { files: 3, added: 20, removed: 4 }, checks: [{ command: "npm run typecheck", ok: true, seconds: 3 }, { command: "npm test", ok: false, seconds: 9, output: "1 test failed: refund" }] }),
    work("ask", "Install the client", { status: "waiting_user", engine: "codex", ask: { id: "7", text: "Command: npm install left-pad", answerable: true } }),
    work("fine", "Read the docs", { status: "done", endedAt: 2 }),
    work("broken", "Update the page", { status: "failed", endedAt: 2, error: "The model request failed" }),
  ];
  const actions: unknown[] = [];
  await page.route("**/api/bots", async (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      actions.push(body);
      if (body.action === "merge-work") return route.fulfill({ status: 409, json: { error: "main has uncommitted changes" } });
      if (body.action === "answer-work") Object.assign(works.find((item) => item.id === "ask")!, { status: "running", ask: undefined });
      if (body.action === "stop-work") Object.assign(works[0], { status: "stopped" });
    }
    return route.fulfill({ json: { bots: [{ ...bot, works }] } });
  });
  await settings.getByRole("button", { name: "Close settings" }).click();

  // It has a place of its own: neither a project nor a member of a group.
  const list = page.getByRole(isMobile ? "menu" : "navigation", { name: "Project workspaces" });
  const openList = async () => { if (isMobile) await page.getByRole("button", { name: "Switch project" }).click(); };
  const row = list.getByRole("region", { name: "Bots" }).getByRole("button", { name: new RegExp(`^${name}\\.`) });
  await openList();
  await expect(row).toBeVisible();
  await expect(list.getByText(name)).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath("bot-section.png") });
  await row.click();
  const card = page.getByRole("region", { name: `${name} work` });
  await expect(card).toBeVisible();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.reload();
  await expect(card).toContainText("1 needs you · 1 running · 1 to merge");
  await expect(card).toContainText("Command: npm install left-pad");
  await expect(card).toContainText("✓ npm run typecheck");
  await expect(card).not.toContainText("Read the docs");
  await expect(card).toContainText("3 files +20 −4");
  await expect(card).toContainText("The model request failed");
  expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("bot-card.png") });

  // Still apart after it was opened, and its page has no path, branches, agents or files.
  await openList();
  await expect(row).toHaveAttribute("aria-current", "page");
  await expect(row).toHaveAccessibleName(`${name}. 1 needs you · 1 running · 1 to merge`);
  await expect(list.getByText(name)).toHaveCount(1);
  await expect(list.getByText("workspace", { exact: true })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("bot-active.png") });
  expect(JSON.stringify((await (await page.request.get("/api/projects")).json()).projects)).not.toContain(bot.workspace);
  if (isMobile) { await page.keyboard.press("Escape"); await page.getByRole("button", { name: "Show sidebar" }).click(); }
  const column = page.locator(".sidebar-container");
  await expect(column.locator(".bot-identity")).toContainText(name);
  await expect(column.getByText("Chats", { exact: true })).toBeVisible();
  await expect(column.getByRole("navigation", { name: "Sidebar modules" })).toHaveCount(0);
  await expect(column.getByText("Explorer", { exact: true })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("bot-column.png") });
  if (isMobile) await page.locator(".sidebar-overlay-backdrop").click({ position: { x: page.viewportSize()!.width - 8, y: 300 } });

  await card.getByText("✕ npm test").click();
  await expect(card).toContainText("1 test failed: refund");
  await card.getByRole("button", { name: "Show 1 finished" }).click();
  await expect(card).toContainText("Read the docs");
  await card.getByRole("button", { name: "Allow for Install the client" }).click();
  await expect(card).not.toContainText("npm install left-pad");

  await card.getByRole("button", { name: "Stop Look around" }).click();
  await expect(card).toContainText("Stopped");
  page.once("dialog", (dialog) => { expect(dialog.message()).toContain("into main of api"); expect(dialog.message()).toContain("“npm test” FAILED"); void dialog.accept(); });
  await card.getByRole("button", { name: /^Merge/ }).click();
  await expect(card.getByRole("alert")).toHaveText("main has uncommitted changes");
  expect(actions).toEqual([{ action: "answer-work", id: bot.id, workId: "ask", askId: "7", allow: true }, { action: "stop-work", id: bot.id, workId: "run" }, { action: "merge-work", id: bot.id, workId: "change" }]);
  await expect(page.getByRole("textbox", { name: "Message… Type / for commands, @ for files" })).toBeVisible();

  await card.getByRole("button", { name: `${name} settings` }).click();
  await expect(settings.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await settings.getByLabel("Role", { exact: true }).fill("Changed");
  page.once("dialog", (dialog) => void dialog.dismiss());
  await settings.getByRole("button", { name: "Close settings" }).click();
  await expect(settings.getByLabel("Role", { exact: true })).toHaveValue("Changed");
  await page.request.patch("/api/bots", { data: { action: "delete", id: bot.id } }).catch(() => undefined);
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
    answer("/api/bots", { bots: [{ id: "lead-0a1b2c", name: "Lead", workspace: folder, description: "", paused: false, grants: [], works: [], memories: [], schedules: [], limits: {} }] });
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
    await expect(page.locator(".bot-identity")).toContainText("Lead");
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
