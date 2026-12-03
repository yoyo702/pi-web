import { expect, test, type Page } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { DevelopmentTaskList, DevelopmentTaskRecord } from "../lib/development-tasks";

async function setup(page: Page) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-task-browser-"));
  const actualCwd = await import("node:fs/promises").then((fs) => fs.realpath(cwd));
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  const launches: string[] = [];
  for (const engine of ["claude", "codex"]) await page.route(`**/api/${engine}/**`, (route) => {
    if (route.request().method() === "POST") launches.push(route.request().url());
    return route.fulfill({ json: { commands: [], models: [], result: { data: [] } } });
  });
  await page.route("**/api/agent/new", (route) => { launches.push(route.request().url()); return route.fulfill({ status: 500, json: { error: "A task draft must not launch an Agent" } }); });
  await page.route("**/api/models", (route) => route.fulfill({ json: { models: {}, modelList: [], defaultModel: null } }));
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  await page.unroute("**/api/cwd/validate");
  const granted = await page.request.post("/api/cwd/validate", { data: { cwd: actualCwd } });
  expect(granted.ok()).toBe(true);
  const info = { ...session, cwd: actualCwd, projectRoot: actualCwd };
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [info], runningSessionIds: [] } }));
  await page.route(`**/api/sessions/${session.id}?*`, (route) => route.fulfill({ json: {
    sessionId: info.id, filePath: info.path, info, leafId: "tip", tree: [], context: { messages: [{ role: "user", content: "Start the task", timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: "Working on it" }], timestamp: 2 }], entryIds: ["u", "a"], thinkingLevel: "medium", model: null },
  } }));
  await page.reload();
  await expect(page.getByText("Working on it", { exact: true })).toBeVisible();
  const open = async () => {
    await page.getByRole("button", { name: "开发任务", exact: true }).filter({ visible: true }).click();
    const panel = page.getByRole("dialog", { name: "开发任务", exact: true });
    await expect(panel).toBeVisible();
    await expect(panel.locator("header")).toContainText(actualCwd);
    return panel;
  };
  return { cwd: actualCwd, open, launches, agentPosts };
}

async function createTask(page: Page, cwd: string, title = "手机恢复消息") {
  const response = await page.request.post("/api/development-tasks", { data: { confirmed: true, cwd, title, goal: "恢复前台后补齐消息", acceptance: ["补齐最终回复", "不出现重复消息"] } });
  expect(response.status()).toBe(201);
  return (await response.json()).task as DevelopmentTaskRecord;
}

test("project-local tasks create real files, update progress, edit documents and reflect Agent changes", async ({ page }, testInfo) => {
  const { cwd, open, launches, agentPosts } = await setup(page);
  try {
    await page.locator("textarea:visible").last().fill("我想修复手机恢复消息的问题");
    let panel = await open();
    await expect(panel.getByRole("button", { name: "新建任务", exact: true })).toHaveCount(0);
    const tabsBefore = await page.getByRole("tablist", { name: "Workspace tabs", exact: true }).getByRole("tab").count();
    await panel.getByRole("button", { name: "在聊天中规划", exact: true }).first().click();
    await expect(panel).toBeHidden();
    await expect(page.locator("textarea:visible").last()).toHaveValue(/先在聊天里给出方案/);
    await expect(page.locator("textarea:visible").last()).toHaveValue(/只有我明确确认生成任务后/);
    await expect(page.locator("textarea:visible").last()).toHaveValue(/我想修复手机恢复消息的问题/);
    expect(await page.getByRole("tablist", { name: "Workspace tabs", exact: true }).getByRole("tab").count()).toBe(tabsBefore);
    const before = await page.request.get(`/api/development-tasks?cwd=${encodeURIComponent(cwd)}`);
    expect((await before.json()).tasks).toEqual([]);
    const planFile = join(cwd, "dev-notes", ".confirmed-plan.json");
    await writeFile(planFile, JSON.stringify({ title: "手机恢复消息", goal: "聊天中确认：恢复前台后补齐消息，不打断运行。", acceptance: ["补齐最终回复", "不出现重复消息"] }));
    execFileSync(process.execPath, [join(cwd, "dev-notes/task.cjs"), "create", "--file", planFile, "--confirmed"]);
    panel = await open();
    await expect(panel.getByRole("heading", { name: "手机恢复消息", level: 2, exact: true })).toBeVisible();
    await expect(panel.getByText("验收进度 · 0/2 项通过", { exact: true })).toBeVisible();
    expect(await readFile(join(cwd, ".gitignore"), "utf8")).toContain("/dev-notes/");
    await panel.getByRole("checkbox", { name: "补齐最终回复", exact: true }).check();
    await expect(panel.getByText("验收进度 · 1/2 项通过", { exact: true })).toBeVisible();
    await panel.getByRole("combobox", { name: "任务状态", exact: true }).selectOption("completed");
    await expect(panel.getByRole("alert")).toContainText("通过所有验收项");
    await panel.getByRole("tab", { name: "进度与验证", exact: true }).click();
    await panel.getByRole("button", { name: "编辑文档", exact: true }).click();
    await panel.getByRole("textbox", { name: "进度与验证正文", exact: true }).fill("# 验证记录\n\n最终回复已补齐，重复消息仍需检查。");
    await panel.getByRole("button", { name: "保存文档", exact: true }).click();
    await expect(panel.getByText("最终回复已补齐，重复消息仍需检查。", { exact: true })).toBeVisible();
    const response = await page.request.get(`/api/development-tasks?cwd=${encodeURIComponent(cwd)}`);
    const task = ((await response.json()) as DevelopmentTaskList).tasks[0];
    const helper = join(cwd, "dev-notes", "task.cjs");
    execFileSync(process.execPath, [helper, "check", task.id, task.checklist[1].id, "--version", task.version, "--done", "true"]);
    await expect(panel.getByText("验收进度 · 2/2 项通过", { exact: true })).toBeVisible({ timeout: 12_000 });
    await panel.getByRole("combobox", { name: "任务状态", exact: true }).selectOption("completed");
    await expect(panel.getByRole("combobox", { name: "任务状态", exact: true })).toHaveValue("completed");
    await page.screenshot({ path: testInfo.outputPath("development-tasks.png"), fullPage: true });
    const bounds = await panel.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    await panel.getByRole("button", { name: "关闭开发任务", exact: true }).click();
    await page.reload();
    panel = await open();
    await expect(panel.getByRole("checkbox", { name: "不出现重复消息", exact: true })).toBeChecked();
    expect(launches).toEqual([]);
    expect(agentPosts.filter((post) => ["prompt", "abort", "reload"].includes(String(post.type)))).toEqual([]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("document conflicts retain drafts, cancellation preserves edits, and handoffs prepare all three composers", async ({ page }) => {
  const { cwd, open, launches } = await setup(page);
  try {
    const task = await createTask(page, cwd);
    let panel = await open();
    await panel.getByRole("tab", { name: "调查与方案", exact: true }).click();
    await panel.getByRole("button", { name: "编辑文档", exact: true }).click();
    const editor = panel.getByRole("textbox", { name: "调查与方案正文", exact: true });
    await editor.fill("保留当前草稿");
    await writeFile(join(cwd, "dev-notes", task.id, "research.md"), "另一个 Agent 的新结论\n");
    await panel.getByRole("button", { name: "保存文档", exact: true }).click();
    await expect(panel.getByRole("alert")).toContainText("文档已被其他会话修改");
    await expect(editor).toHaveValue("保留当前草稿");
    await panel.getByRole("button", { name: "刷新开发任务", exact: true }).click();
    await expect(panel.getByRole("alert")).toContainText("文档已被其他会话修改");
    await expect(editor).toHaveValue("保留当前草稿");
    await panel.getByRole("button", { name: "读取最新版本（保留草稿）", exact: true }).click();
    await panel.getByText("核对已读取的磁盘版本", { exact: true }).click();
    await expect(panel.locator("pre")).toContainText("另一个 Agent 的新结论");
    await expect(editor).toHaveValue("保留当前草稿");
    page.once("dialog", (dialog) => dialog.dismiss());
    await page.keyboard.press("Escape");
    await expect(panel).toBeVisible();
    await expect(editor).toHaveValue("保留当前草稿");
    page.once("dialog", (dialog) => dialog.accept());
    await panel.getByRole("button", { name: "取消编辑", exact: true }).click();
    await expect(panel.getByText("另一个 Agent 的新结论", { exact: true })).toBeVisible();
    for (const engine of ["pi", "claude", "codex"]) {
      await panel.getByRole("combobox", { name: "接续工具", exact: true }).selectOption(engine);
      await panel.getByRole("button", { name: "继续处理", exact: true }).click();
      await expect(panel).toBeHidden();
      const cards = page.getByRole("region", { name: "开发任务进度", exact: true }).filter({ visible: true });
      await expect(cards.getByRole("article", { name: task.title, exact: true })).toBeVisible({ timeout: 12_000 });
      await expect(cards).toContainText("当前聊天");
      const composer = page.locator("textarea:visible").last();
      await expect(composer).toHaveValue(new RegExp(`dev-notes/${task.id}/task.json`));
      await expect(composer).toHaveValue(/dev-notes\/SKILL.md/);
      expect(launches).toEqual([]);
      panel = await open();
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("the task panel remains usable without native modal dialog support", async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(HTMLDialogElement.prototype, "showModal", { value: undefined, configurable: true }); });
  const { cwd, open } = await setup(page);
  try {
    await createTask(page, cwd, "兼容模式任务");
    const panel = await open();
    await expect(panel.getByRole("heading", { name: "兼容模式任务", level: 2, exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "关闭开发任务", exact: true }).focus();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(page.getByRole("button", { name: "开发任务", exact: true }).filter({ visible: true })).toBeFocused();
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("current-chat continuation links its existing ID; other tools restore unsent task chats", async ({ page }) => {
  const { cwd, open } = await setup(page);
  try {
    const task = await createTask(page, cwd, "会话关联任务");
    for (const engine of ["pi", "claude", "codex"]) {
      const id = engine === "pi" ? session.id : `task-linked-${engine}`;
      const panel = await open();
      await panel.getByRole("combobox", { name: "接续工具", exact: true }).selectOption(engine);
      await panel.getByRole("button", { name: "继续处理", exact: true }).click();
      await expect(panel).toBeHidden();
      if (engine !== "pi") {
        await page.reload();
        // Workspace restoration may show Pi first; reopening the persisted task
        // tab must keep its unsent draft and task identity.
        await page.getByRole("tab", { name: "会话关联任务", exact: true }).last().click();
      }
      const composer = page.locator("textarea:visible").last();
      await expect(composer).toHaveValue(new RegExp(`dev-notes/${task.id}/task.json`));
      if (engine !== "pi") {
        await page.route(`**/api/${engine}/chat`, (route) => route.fulfill({ json: engine === "codex" ? { threadId: id } : { sessionId: id } }));
      }
      await composer.press("Enter");
      await expect.poll(async () => {
        const response = await page.request.get(`/api/development-tasks?cwd=${encodeURIComponent(cwd)}`);
        const data = await response.json() as DevelopmentTaskList;
        return data.tasks[0].sessions.some((session) => session.engine === engine && session.id === id);
      }).toBe(true);
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("slow list and document reads complete despite periodic refresh and focus bursts", async ({ page }) => {
  test.setTimeout(45_000);
  const { cwd, open, launches } = await setup(page);
  try {
    await createTask(page, cwd, "慢网任务");
    let listReads = 0, documentReads = 0;
    await page.route("**/api/development-tasks?**", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const url = new URL(route.request().url());
      if (url.searchParams.has("document")) documentReads++; else listReads++;
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 6200));
      await route.fulfill({ response }).catch(() => {});
    });
    const panel = await open();
    for (let i = 0; i < 3; i++) await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(panel.getByRole("heading", { name: "慢网任务", level: 2, exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByRole("tabpanel")).toContainText("恢复前台后补齐消息", { timeout: 15_000 });
    expect(listReads).toBeLessThanOrEqual(3);
    expect(documentReads).toBe(1);
    expect(launches).toEqual([]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("inline task cards follow file milestones, preserve the composer and open the selected record", async ({ page }, testInfo) => {
  const { cwd, launches, agentPosts } = await setup(page);
  try {
    const create = async (title: string, sessions: { engine: string; id: string }[] = []) => {
      const response = await page.request.post("/api/development-tasks", { data: { confirmed: true, cwd, title, goal: "聊天确认后执行", steps: ["调查恢复流程", "实现修复", "验证结果"], acceptance: ["消息完整"], sessions } });
      expect(response.status()).toBe(201);
      return (await response.json()).task as DevelopmentTaskRecord;
    };
    let task = await create("聊天内联进度", [{ engine: "pi", id: session.id }]);
    await create("另一个会话的工作", [{ engine: "codex", id: session.id }]);
    await create("未关联的项目任务");
    const cards = page.getByRole("region", { name: "开发任务进度", exact: true }).filter({ visible: true });
    const card = cards.getByRole("article", { name: "聊天内联进度", exact: true });
    await expect(card).toBeVisible({ timeout: 12_000 });
    await expect(card).toContainText("当前聊天");
    await expect(cards.getByRole("article", { name: "另一个会话的工作" })).toHaveCount(0);
    await expect(cards.getByRole("article", { name: "未关联的项目任务" })).toContainText("项目任务");
    const composer = page.locator("textarea:visible").last();
    await composer.fill("正在写的需求草稿");
    const helper = join(cwd, "dev-notes", "task.cjs");
    const patchFile = join(cwd, "dev-notes", ".milestone.json");
    await writeFile(patchFile, JSON.stringify({ status: "in_progress", nextAction: "补充恢复场景验证", steps: task.steps!.map((step, index) => ({ ...step, status: index === 0 ? "completed" : index === 1 ? "in_progress" : "pending" })) }));
    task = JSON.parse(execFileSync(process.execPath, [helper, "update", task.id, "--version", task.version, "--file", patchFile], { encoding: "utf8" }));
    await expect(card.getByRole("progressbar", { name: "开发步骤" })).toHaveAttribute("aria-valuenow", "1", { timeout: 12_000 });
    await expect(card).toContainText("正在进行：实现修复");
    await expect(card).toContainText("验收 0/1");
    await expect(card).toContainText("下一步：补充恢复场景验证");
    await card.locator("summary").click();
    await expect(card.getByRole("list", { name: "开发步骤明细" })).toContainText("验证结果");
    await expect(composer).toBeInViewport();
    await expect(composer).toHaveValue("正在写的需求草稿");
    await page.screenshot({ path: testInfo.outputPath("inline-development-tasks.png"), fullPage: true });
    await card.getByRole("button", { name: "查看记录", exact: true }).click();
    const panel = page.getByRole("dialog", { name: "开发任务", exact: true });
    await expect(panel.getByRole("heading", { name: "聊天内联进度", level: 2, exact: true })).toBeVisible();
    await expect(panel.getByRole("combobox", { name: "步骤：实现修复" })).toHaveValue("in_progress");
    await panel.getByRole("button", { name: "关闭开发任务", exact: true }).click();
    await expect(composer).toHaveValue("正在写的需求草稿");
    expect(launches).toEqual([]);
    expect(agentPosts.filter((body) => body.type === "prompt")).toEqual([]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
