import { expect, test, type Page, type TestInfo } from "./support/test";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DevTaskList, DraftRecord, TaskV2Record } from "../lib/dev-tasks-types";

// Drafts, plans, reviews and tasks are seeded through the real core (the same module the API uses);
// the Pi sessions are mocked, so no agent runtime starts and no model request is made.
const core = createRequire(__filename)("../server/dev-tasks/index.cjs");

const MAIN = "dev-task-main";
const OTHER = "dev-task-other";
const COMPOSER = "Message… Type / for commands, @ for files";
const MODEL = { provider: "openai-codex", model: "gpt-5.6-sol" };

interface Fixture { cwd: string; agentPosts: Record<string, unknown>[]; launches: string[]; select(id: string): Promise<void> }

function sessionInfo(cwd: string, id: string, firstMessage: string) {
  return { id, path: join(cwd, `${id}.jsonl`), cwd, projectRoot: cwd, created: "2026-12-03T00:00:00.000Z", modified: "2026-12-03T00:01:00.000Z", messageCount: 2, firstMessage };
}

async function setup(page: Page, options: { seed?(cwd: string): Promise<void> | void; centerTabs?: boolean; sidePanel?: boolean } = {}): Promise<Fixture> {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-web-dev-tasks-")));
  await options.seed?.(cwd);
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  if (options.centerTabs) {
    await page.addInitScript(({ key, tabs }) => { if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ tabs, activeId: "pi" })); }, {
      key: `pi-web:workspace-tabs:${encodeURIComponent(cwd)}`,
      tabs: [
        { id: "claude-chat:new-e2e", label: "New Claude chat", kind: "claude-chat", cwd, newChat: true, permissionMode: "default" },
        { id: "codex-chat:new-e2e", label: "New Codex chat", kind: "codex-chat", cwd, newChat: true, approvalPolicy: "untrusted" },
      ],
    });
  }
  if (options.sidePanel) {
    await page.addInitScript(({ key }) => { if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ tabs: [{ id: "dev-tasks", label: "开发任务", kind: "dev-tasks" }], activeId: "dev-tasks", open: true })); }, { key: `pi-web:right-panel-tabs:${encodeURIComponent(cwd)}` });
  }
  const launches: string[] = [];
  for (const engine of ["claude", "codex"]) await page.route(`**/api/${engine}/**`, (route) => {
    if (route.request().method() === "POST") launches.push(route.request().url());
    return route.fulfill({ json: { commands: [], models: [], sessions: [], nextCursor: null, result: { data: [] } } });
  });
  await page.route("**/api/agent/new", (route) => { launches.push(route.request().url()); return route.fulfill({ status: 500, json: { error: "Task flows must not launch an Agent" } }); });
  await page.route((url) => url.pathname === "/api/models", (route) => route.fulfill({ json: {
    models: {}, defaultModel: null, thinkingLevels: {},
    modelList: [{ id: MODEL.model, name: "GPT 5.6 Sol", provider: MODEL.provider }, { id: "opus-e2e", name: "Opus E2E", provider: "anthropic" }],
  } }));

  const sessions = [sessionInfo(cwd, MAIN, "主聊天"), sessionInfo(cwd, OTHER, "另一个聊天")];
  const byId = (id: string) => sessions.find((item) => item.id === id);
  const agentPosts: Record<string, unknown>[] = [];
  const context = (id: string) => ({
    messages: [{ role: "user", content: `${byId(id)!.firstMessage}的问题`, timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: `${byId(id)!.firstMessage}的回复` }], stopReason: "stop", timestamp: 2 }],
    entryIds: [`${id}-u`, `${id}-a`], thinkingLevel: "medium", model: { provider: MODEL.provider, modelId: MODEL.model },
  });
  const idle = { running: false, state: { isStreaming: false, isPromptRunning: false, isBashRunning: false, isCompacting: false, contextRecovery: null, pendingExtensionUiRequests: [] } };
  // Matched by exact path so the global /api/agent/running stream stays real.
  const sessionPath = /^\/api\/sessions\/([^/]+)(\/state|\/context|\/meta)?$/;
  await page.route((url) => { const match = sessionPath.exec(url.pathname); return Boolean(match && byId(decodeURIComponent(match[1]))); }, (route) => {
    const url = new URL(route.request().url());
    const [, raw, sub] = sessionPath.exec(url.pathname)!;
    const id = decodeURIComponent(raw);
    if (sub === "/state") return route.fulfill({ json: idle });
    if (sub === "/meta") return route.fulfill({ json: { modified: byId(id)!.modified, size: 100 } });
    if (sub === "/context") return route.fulfill({ json: { context: context(id) } });
    return route.fulfill({ json: { sessionId: id, filePath: byId(id)!.path, info: byId(id), leafId: `${id}-a`, tree: [], context: context(id) } });
  });
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions, runningSessionIds: [] } }));
  const agentPath = /^\/api\/agent\/([^/]+)(\/events)?$/;
  await page.route((url) => { const match = agentPath.exec(url.pathname); return Boolean(match && byId(decodeURIComponent(match[1]))); }, (route) => {
    const [, raw, events] = agentPath.exec(new URL(route.request().url()).pathname)!;
    if (events) return route.fulfill({ headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" }, body: `data: ${JSON.stringify({ type: "connected", sessionId: decodeURIComponent(raw) })}\n\n` });
    if (route.request().method() !== "POST") return route.fulfill({ json: idle });
    agentPosts.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ json: { success: true, data: [] } });
  });
  const granted = await page.request.post("/api/cwd/validate", { data: { cwd } });
  expect(granted.ok()).toBe(true);
  const select = async (id: string) => {
    await page.goto(`/?session=${id}`);
    await expect(page.getByText(`${byId(id)!.firstMessage}的回复`, { exact: true })).toBeVisible();
  };
  return { cwd, agentPosts, launches, select };
}

// ---- Core seeding ----

function testCase(id: string, acceptance = 0) {
  return { id, acceptance, given: `${id} 的前提`, when: `${id} 的操作`, then: `${id} 的结果`, kind: "unit", file: `lib/${id}.test.mjs` };
}
function spec(id: string, title: string, door: "one-way" | "two-way", cases: string[], dependsOn: string[] = []) {
  return {
    id, title, position: `${title}在整体中的位置`, goal: `${title}的目标`, scope: `${title}的范围`,
    acceptance: [`${title}可以验证`], steps: [`实现${title}`, `测试${title}`],
    files: [{ path: `lib/${id}.ts`, action: "modify" }], interfaces: { consumes: [], produces: [`${id}()`] },
    constraints: [], reviewFocus: [], door, doorReason: door === "one-way" ? "改变存储格式，回退代价高" : "界面调整，随时可改",
    dependsOn, testCases: cases.map((item) => testCase(item)),
  };
}
const PLAN = {
  schemaVersion: 1, size: "full", conflicts: [], docs: [{ path: "docs/product/example.md", change: "说明新流程" }],
  specs: [spec("storage", "存储迁移", "one-way", ["storage-read", "storage-write"]), spec("panel", "面板调整", "two-way", ["panel-view"], ["storage"])],
};
const DISPUTE = { id: "r1-limit", severity: "important", target: "plan", specId: "storage", text: "迁移失败时没有回退方案" };

/** A draft owned by `main`, advanced to `until` through the same core calls the agents use. */
function seedDraft(cwd: string, options: { title?: string; until?: "aligning" | "reviewing" | "awaiting_confirmation"; main?: string; plan?: unknown; issues?: unknown[] } = {}): DraftRecord {
  const until = options.until ?? "awaiting_confirmation";
  let draft = core.startDraft(cwd, { title: options.title ?? "消息恢复改造", mainSession: { engine: "pi", id: options.main ?? MAIN } });
  if (until === "aligning") return draft;
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify(options.plan ?? PLAN, null, 2));
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  if (until === "reviewing") return draft;
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], replies: [], issues: options.issues ?? [DISPUTE] });
  const ready = core.planReady(cwd, draft.id, draft.version);
  expect(ready.errors).toEqual([]);
  return ready.draft;
}
function seedTask(cwd: string, title = "消息恢复改造"): TaskV2Record {
  const draft = seedDraft(cwd, { title, issues: [] });
  return core.confirmDraft(cwd, draft.id, draft.version, { approvedTestCases: { storage: true } });
}
const list = (cwd: string): DevTaskList => core.list(cwd);
async function seedLegacyTask(folder: string, id: string) {
  await mkdir(join(folder, id), { recursive: true });
  await writeFile(join(folder, id, "task.json"), JSON.stringify({
    schemaVersion: 1, id, title: "旧版手机恢复", status: "in_progress", nextAction: "补齐验证", sessions: [],
    checklist: [{ id: "final-reply", text: "补齐最终回复", done: true }, { id: "no-duplicates", text: "不出现重复消息", done: false }],
    createdAt: "2026-05-01T00:00:00.000Z", updatedAt: "2026-05-02T00:00:00.000Z",
  }, null, 2) + "\n");
  await writeFile(join(folder, id, "requirements.md"), "# 旧版需求\n\n恢复前台后补齐消息。\n");
}

const card = (page: Page) => page.getByRole("region", { name: "开发任务", exact: true }).filter({ visible: true });
const composer = (page: Page) => page.getByPlaceholder(COMPOSER).filter({ visible: true });
const isMobile = (info: TestInfo) => info.project.name.startsWith("mobile");
/** The dev-tasks side tab content (the side panel's own scroll root). */
const sideTab = (page: Page) => page.getByRole("button", { name: "刷新开发任务", exact: true }).filter({ visible: true }).locator("xpath=ancestor::div[1]");
async function openCardBody(page: Page, info: TestInfo) {
  if (!isMobile(info)) return;
  // The card arrives with the first records read; checking before then left it collapsed.
  await expect(card(page)).toBeVisible({ timeout: 12_000 });
  const summary = card(page).getByRole("button", { expanded: false });
  if (await summary.count()) await summary.click();
}

/** Records whether the "task moved or deleted" text is ever rendered, however briefly. */
async function watchMissingTask(page: Page) {
  await page.evaluate(() => {
    const flag = window as unknown as { __devTaskMissingSeen?: boolean };
    flag.__devTaskMissingSeen = false;
    const check = () => { if (document.body.textContent?.includes("任务已被移动或删除")) flag.__devTaskMissingSeen = true; };
    new MutationObserver(check).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
}
const sawMissingTask = (page: Page) => page.evaluate(() => (window as unknown as { __devTaskMissingSeen?: boolean }).__devTaskMissingSeen === true);
/** Finish every spec as the implementing agent would, which leaves the task waiting in review. */
function finishAllSpecs(cwd: string, task: TaskV2Record): TaskV2Record {
  let current = task;
  for (const item of task.specs) {
    current = core.updateSpec(cwd, current.id, current.version, item.id, {
      status: "completed", steps: item.steps.map((step) => ({ ...step, status: "completed" })), checklist: item.checklist.map((check) => ({ ...check, done: true })),
    }, "agent");
  }
  return current;
}

test.afterEach(async ({ page }, info) => {
  if (info.status !== info.expectedStatus) await page.screenshot({ path: info.outputPath("failure.png"), fullPage: true }).catch(() => {});
});

test("card appears only in the owning Pi chat from plan review onward", async ({ page }, info) => {
  let draft: DraftRecord | null = null;
  const { cwd, select, launches, agentPosts } = await setup(page, { centerTabs: true, seed: (dir) => { draft = seedDraft(dir, { until: "aligning" }); } });
  try {
    const firstRead = page.waitForResponse((response) => response.url().includes("/api/development-tasks?cwd="));
    await select(MAIN);
    await firstRead;
    await expect(card(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^(开发)?任务$/ })).toHaveCount(0);

    // Planning → reviewing: the card follows the draft on its own poll.
    let current = core.setDraftState(cwd, draft!.id, draft!.version, "planning");
    writeFileSync(join(cwd, "dev-tasks", "drafts", current.id, "plan.json"), JSON.stringify(PLAN));
    current = core.setDraftState(cwd, current.id, current.version, "reviewing");
    await expect(card(page)).toBeVisible({ timeout: 12_000 });
    await openCardBody(page, info);
    await expect(card(page).getByRole("list", { name: "阶段" }).locator("[aria-current=step]")).toHaveText("方案评审");
    await expect(card(page)).toContainText("存储迁移");
    await expect(card(page)).toContainText("评审中");

    current = core.recordReview(cwd, current.id, current.version, { round: 1, verdicts: [], replies: [], issues: [DISPUTE] });
    core.planReady(cwd, current.id, current.version);
    await expect(card(page).getByRole("button", { name: "查看并确认", exact: true })).toBeVisible({ timeout: 12_000 });
    await expect(card(page)).toContainText("方案待你确认（1 个分歧待裁决）");

    await select(OTHER);
    await page.waitForResponse((response) => response.url().includes("/api/development-tasks?cwd="));
    await expect(card(page)).toHaveCount(0);

    await select(MAIN);
    await expect(card(page)).toBeVisible({ timeout: 12_000 });
    const tabs = page.getByRole("tablist", { name: "Workspace tabs", exact: true }).filter({ visible: true });
    for (const label of ["New Claude chat", "New Codex chat"]) {
      await tabs.getByRole("tab", { name: label }).click();
      await expect(page.getByPlaceholder(COMPOSER).filter({ visible: true })).toHaveCount(0);
      await expect(card(page)).toHaveCount(0);
    }
    await expect(page.getByRole("button", { name: /^(开发)?任务$/ })).toHaveCount(0);
    expect(launches).toEqual([]);
    expect(agentPosts.filter((post) => post.type === "prompt")).toEqual([]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("confirmation requires one-way test approvals and dispute rulings, then inserts a continuation draft", async ({ page }, info) => {
  const { cwd, select, agentPosts, launches } = await setup(page, { seed: (dir) => { seedDraft(dir); } });
  try {
    await select(MAIN);
    await composer(page).fill("我的草稿");
    await openCardBody(page, info);
    await card(page).getByRole("button", { name: "查看并确认", exact: true }).click();
    const view = sideTab(page);
    await expect(view.getByRole("heading", { name: "消息恢复改造", level: 2 })).toBeVisible();
    const blockers = view.getByRole("list", { name: "尚未满足的条件" });
    const confirm = view.getByRole("button", { name: "确认方案", exact: true });
    await expect(blockers).toContainText("“存储迁移”是单向门，还有 2 个测试用例未通过");
    await expect(blockers).toContainText("还有 1 个分歧需要你的裁决");
    await expect(confirm).toBeDisabled();

    await view.getByRole("checkbox", { name: "通过测试用例 storage-read" }).check();
    await expect(blockers).toContainText("还有 1 个测试用例未通过");
    await view.getByRole("checkbox", { name: "通过测试用例 storage-write" }).check();
    await expect(blockers).not.toContainText("存储迁移");
    // Raising the two-way spec to one-way makes its tests mandatory too.
    await view.getByRole("combobox", { name: "面板调整 门类" }).selectOption("one-way");
    await expect(blockers).toContainText("“面板调整”是单向门，还有 1 个测试用例未通过");
    await view.getByRole("checkbox", { name: "通过测试用例 panel-view" }).check();
    await view.getByRole("textbox", { name: /你的裁决/ }).fill("先补回退脚本再迁移");
    await expect(blockers).toHaveCount(0);
    await expect(confirm).toBeEnabled();
    await watchMissingTask(page);
    await confirm.click();

    await expect.poll(() => list(cwd).tasks.length).toBe(1);
    const task = list(cwd).tasks[0] as TaskV2Record;
    // The tab opens the new task without flashing "moved or deleted" from the pre-confirmation list
    // (phones close the panel to show the composer, so only desktop sees the task view itself).
    if (!isMobile(info)) await expect(view.getByRole("region", { name: "子 Spec 存储迁移" })).toBeVisible();
    else await expect(composer(page)).toHaveValue(new RegExp(`dev-tasks/${task.id}/task.json`));
    expect(await sawMissingTask(page)).toBe(false);
    expect(task.schemaVersion).toBe(2);
    expect(task.mainSession).toEqual({ engine: "pi", id: MAIN });
    expect(task.specs.map((item) => [item.id, item.door, item.doorSetBy])).toEqual([["storage", "one-way", "ai"], ["panel", "one-way", "user"]]);
    expect(task.decisions.map((item) => item.kind)).toEqual(["tests", "door", "tests", "ruling", "confirm"]);
    expect(task.decisions.every((item) => item.by === "user")).toBe(true);
    expect(task.decisions.find((item) => item.kind === "ruling")!.detail).toContain("先补回退脚本再迁移");
    expect(existsSync(join(cwd, "dev-tasks", task.id, "specs", "storage", "spec.md"))).toBe(true);

    await expect(composer(page)).toHaveValue(new RegExp(`dev-tasks/${task.id}/task.json`));
    await expect(composer(page)).toHaveValue(/我的草稿$/);
    await expect(composer(page)).toBeInViewport();
    await openCardBody(page, info);
    await expect(card(page).getByRole("list", { name: "阶段" }).locator("[aria-current=step]")).toHaveText("实施", { timeout: 12_000 });
    expect(agentPosts.filter((post) => post.type === "prompt")).toEqual([]);
    expect(launches).toEqual([]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("confirming from the tab inserts the continuation into the task's main chat while another chat is selected", async ({ page }, info) => {
  test.skip(isMobile(info), "the sidebar session switch is a desktop layout");
  const { cwd, select, agentPosts } = await setup(page, { seed: (dir) => { seedDraft(dir, { issues: [] }); } });
  try {
    await select(MAIN);
    await card(page).getByRole("button", { name: "查看并确认", exact: true }).click();
    const view = sideTab(page);
    await expect(view.getByRole("heading", { name: "消息恢复改造", level: 2 })).toBeVisible();
    // Switch the chat to the other session; the tab stays on the draft.
    await page.getByText("另一个聊天", { exact: true }).first().click();
    await expect(page).toHaveURL(new RegExp(`session=${OTHER}`));
    await expect(page.getByText("另一个聊天的回复", { exact: true })).toBeVisible();
    await composer(page).fill("另一个聊天的草稿");
    await expect(card(page)).toHaveCount(0);

    for (const id of ["storage-read", "storage-write"]) await view.getByRole("checkbox", { name: `通过测试用例 ${id}` }).check();
    await view.getByRole("button", { name: "确认方案", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`session=${MAIN}`));
    await expect(page.getByText("主聊天的回复", { exact: true })).toBeVisible();
    const task = list(cwd).tasks[0];
    await expect(composer(page)).toHaveValue(new RegExp(`dev-tasks/${task.id}/task.json`));
    await expect(view.getByRole("status").filter({ hasText: "接续提示已放入该任务主聊天" })).toBeVisible();

    await page.getByText("另一个聊天", { exact: true }).first().click();
    await expect(page).toHaveURL(new RegExp(`session=${OTHER}`));
    await expect(composer(page)).toHaveValue("另一个聊天的草稿");
    expect(agentPosts.filter((post) => post.type === "prompt")).toEqual([]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("stale confirmation keeps choices and offers reload", async ({ page }, info) => {
  let draft: DraftRecord | null = null;
  const { cwd, select } = await setup(page, { seed: (dir) => { draft = seedDraft(dir); } });
  try {
    await select(MAIN);
    await openCardBody(page, info);
    await card(page).getByRole("button", { name: "查看并确认", exact: true }).click();
    const view = sideTab(page);
    await view.getByRole("checkbox", { name: "通过测试用例 storage-read" }).check();
    await view.getByRole("checkbox", { name: "通过测试用例 storage-write" }).check();
    await view.getByRole("textbox", { name: /你的裁决/ }).fill("保留旧格式一个版本");

    // Another device changes the draft's roles: its version moves on under the open view.
    core.setDraftRoles(cwd, draft!.id, draft!.version, { reviewer: { provider: "anthropic", model: "opus-e2e", thinkingLevel: "high" } });
    const banner = view.getByRole("alert").filter({ hasText: "方案已被更新，重新载入后核对。" });
    await expect(banner).toBeVisible({ timeout: 12_000 });
    await expect(view.getByRole("checkbox", { name: "通过测试用例 storage-read" })).toBeChecked();
    await expect(view.getByRole("textbox", { name: /你的裁决/ })).toHaveValue("保留旧格式一个版本");

    // A confirm with the old version is refused (409) and explained in the same banner.
    await view.getByRole("button", { name: "确认方案", exact: true }).click();
    await expect(banner).toBeVisible();
    expect(list(cwd).tasks).toEqual([]);

    await banner.getByRole("button", { name: "重新载入", exact: true }).click();
    await expect(banner).toHaveCount(0);
    await expect(view.getByRole("checkbox", { name: "通过测试用例 storage-write" })).toBeChecked();
    await expect(view.getByRole("textbox", { name: /你的裁决/ })).toHaveValue("保留旧格式一个版本");
    await view.getByRole("button", { name: "确认方案", exact: true }).click();
    await expect.poll(() => list(cwd).tasks.length).toBe(1);
    expect((list(cwd).tasks[0] as TaskV2Record).roles.reviewer).toEqual({ provider: "anthropic", model: "opus-e2e", thinkingLevel: "high" });
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("a draft abandoned elsewhere while the confirmation is open reports it is gone", async ({ page }, info) => {
  let draft: DraftRecord | null = null;
  const { cwd, select } = await setup(page, { seed: (dir) => { draft = seedDraft(dir); } });
  try {
    await select(MAIN);
    await openCardBody(page, info);
    await card(page).getByRole("button", { name: "查看并确认", exact: true }).click();
    const view = sideTab(page);
    await view.getByRole("checkbox", { name: "通过测试用例 storage-read" }).check();
    core.abandonDraft(cwd, draft!.id, draft!.version);
    const banner = view.getByRole("alert").filter({ hasText: "方案已被更新" });
    await expect(banner).toBeVisible({ timeout: 12_000 });
    await banner.getByRole("button", { name: "重新载入", exact: true }).click();
    const gone = view.getByRole("alert").filter({ hasText: "草稿已不存在" });
    await expect(gone).toContainText("你的勾选和裁决未提交");
    await expect(view.getByRole("button", { name: "确认方案", exact: true })).toBeDisabled();
    await gone.getByRole("button", { name: "返回任务列表", exact: true }).click();
    await expect(view.getByRole("region", { name: "任务" })).toContainText("在 Pi 聊天中规划并确认方案后，任务会出现在这里。");
    await expect(view.getByRole("region", { name: "进行中的草稿" })).toHaveCount(0);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("roles show the main chat default and warn when reviewer equals author", async ({ page }, info) => {
  let draft: DraftRecord | null = null;
  const { cwd, select } = await setup(page, { seed: (dir) => {
    core.writeConfig(dir, { author: { ...MODEL, thinkingLevel: "high" } }, "missing");
    draft = seedDraft(dir, { until: "reviewing" });
  } });
  try {
    await select(MAIN);
    await expect(card(page)).toBeVisible({ timeout: 12_000 });
    await openCardBody(page, info);
    const roles = card(page).getByRole("button", { name: /方案作者/ });
    await expect(roles).toContainText("方案作者 GPT 5.6 Sol · high");
    await expect(roles).toContainText("方案评审 跟随主聊天");
    await expect(roles).toContainText("实施 跟随主聊天");
    // The reviewer follows the chat (gpt-5.6-sol · medium), the author uses high: independent.
    const warning = card(page).getByRole("note");
    await expect(warning).toHaveCount(0);

    await roles.click();
    const editor = card(page).getByRole("group", { name: "角色模型" });
    await editor.getByRole("combobox", { name: "方案作者模型" }).selectOption({ label: "跟随主聊天" });
    // Both roles now follow the same main chat model.
    await expect(warning).toHaveText("评审与作者使用相同模型和思考程度，评审可能缺少独立视角");
    await editor.getByRole("combobox", { name: "方案作者模型" }).selectOption({ label: "Opus E2E · anthropic" });
    await expect(warning).toHaveCount(0);
    await editor.getByRole("combobox", { name: "方案评审模型" }).selectOption({ label: "Opus E2E · anthropic" });
    await expect(warning).toBeVisible();
    await editor.getByRole("combobox", { name: "方案评审思考程度" }).selectOption("high");
    await expect(warning).toHaveCount(0);
    await card(page).getByRole("button", { name: "保存", exact: true }).click();
    await expect(card(page).getByRole("status")).toHaveText("已保存");
    await expect.poll(() => core.loadDraft(cwd, draft!.id).roles).toMatchObject({
      author: { provider: "anthropic", model: "opus-e2e", thinkingLevel: "medium" },
      reviewer: { provider: "anthropic", model: "opus-e2e", thinkingLevel: "high" },
      implementer: null, codeReviewer: null,
    });
    await expect(card(page).getByRole("button", { name: /方案作者/ })).toContainText("方案评审 Opus E2E · high");

    await card(page).getByRole("button", { name: /方案作者/ }).click();
    await card(page).getByRole("button", { name: "设为项目默认", exact: true }).click();
    await expect(card(page).getByRole("status")).toHaveText("已设为项目默认");
    expect(core.readConfig(cwd).roles.reviewer).toEqual({ provider: "anthropic", model: "opus-e2e", thinkingLevel: "high" });
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("history tab lists legacy and new tasks and edits documents", async ({ page }, info) => {
  let task: TaskV2Record | null = null;
  const { cwd, select } = await setup(page, { seed: async (dir) => {
    task = seedTask(dir, "新版存储迁移");
    await seedLegacyTask(join(dir, "dev-tasks"), "2026-05-01-legacy-recovery");
  } });
  try {
    await select(MAIN);
    await expect(card(page)).toBeVisible({ timeout: 12_000 });
    await openCardBody(page, info);
    await card(page).getByRole("button", { name: "历史任务 · 文档", exact: true }).click();
    const view = sideTab(page);
    const tasks = view.getByRole("region", { name: "任务" });
    await expect(tasks.getByRole("button", { name: /新版存储迁移/ })).toContainText("待开始 · 实施 · 子 Spec 0/2", { timeout: 3_000 }); // first read on open, not the 5 s poll
    await expect(tasks.getByRole("button", { name: /旧版手机恢复/ })).toContainText("开发中 · 1/2 项通过 · 旧版任务");

    await tasks.getByRole("button", { name: /旧版手机恢复/ }).click();
    await expect(view.getByText("旧版任务记录（单一清单）。")).toBeVisible();
    const documents = view.getByRole("region", { name: "开发文档" });
    await expect(documents.getByRole("tab")).toHaveText(["需求与验收", "调查与方案", "进度与验证", "完结总结"]);
    await expect(documents.getByRole("tabpanel")).toContainText("恢复前台后补齐消息。");
    await documents.getByRole("tab", { name: "进度与验证" }).click();
    await documents.getByRole("button", { name: "编辑文档", exact: true }).click();
    await documents.getByRole("textbox", { name: "进度与验证正文" }).fill("# 验证\n\n最终回复已补齐。");
    await documents.getByRole("button", { name: "保存文档", exact: true }).click();
    await expect(documents.getByText("最终回复已补齐。", { exact: true })).toBeVisible();
    expect(await readFile(join(cwd, "dev-tasks", "2026-05-01-legacy-recovery", "progress.md"), "utf8")).toBe("# 验证\n\n最终回复已补齐。");

    await view.getByRole("button", { name: "返回任务列表" }).click();
    await tasks.getByRole("button", { name: /新版存储迁移/ }).click();
    await expect(view.getByRole("region", { name: "子 Spec 存储迁移" })).toContainText("门类由 AI 设定");
    await documents.getByRole("tab", { name: "方案评审" }).click();
    await expect(documents.getByRole("tabpanel")).toContainText("方案评审记录");
    await expect(documents.getByRole("tabpanel")).toContainText(`dev-tasks/${task!.id}/plan-review.md`);
    await expect(view.getByRole("button", { name: "在 Pi 中继续", exact: true })).toBeVisible();
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("a project with only an app-managed legacy dev-notes shows its old task after migration", async ({ page }) => {
  const { cwd, select } = await setup(page, { sidePanel: true, seed: (dir) => seedLegacyTask(join(dir, "dev-notes"), "2026-05-01-legacy-recovery") });
  try {
    await select(MAIN);
    const view = sideTab(page);
    await expect(view.getByRole("region", { name: "任务" }).getByRole("button", { name: /旧版手机恢复/ })).toContainText("旧版任务", { timeout: 12_000 });
    expect(existsSync(join(cwd, "dev-notes"))).toBe(false);
    expect(existsSync(join(cwd, "dev-tasks", "2026-05-01-legacy-recovery", "task.json"))).toBe(true);
    await expect(view.locator("footer")).toContainText(`${cwd}/dev-tasks`);
    // The migration through the API route (a Next bundle) also refreshed the shim and the core copy.
    expect(await readFile(join(cwd, "dev-tasks", "task.cjs"), "utf8")).toContain('require("./tool/cli.cjs")');
    expect(existsSync(join(cwd, "dev-tasks", "tool", "cli.cjs"))).toBe(true);
    await expect(view.getByText(/could not refresh the managed workflow files/)).toHaveCount(0);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("planning from the tab installs a working local CLI through the API route", async ({ page }) => {
  let draft: DraftRecord | null = null;
  const { cwd, select } = await setup(page, { sidePanel: true, seed: (dir) => { draft = seedDraft(dir, { until: "aligning" }); } });
  try {
    await select(MAIN);
    const view = sideTab(page);
    await view.getByRole("button", { name: "在聊天中规划", exact: true }).click();
    await expect(composer(page)).toHaveValue(/dev_task_draft_start/);
    await expect(view.getByRole("alert")).toHaveCount(0);
    expect(existsSync(join(cwd, "dev-tasks", "tool", "cli.cjs"))).toBe(true);
    const shown = JSON.parse(execFileSync(process.execPath, ["dev-tasks/task.cjs", "draft-show", draft!.id], { cwd, encoding: "utf8" }));
    expect(shown.id).toBe(draft!.id);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("a dev-notes folder that cannot be migrated shows its tasks read-only", async ({ page }) => {
  const { cwd, select } = await setup(page, { sidePanel: true, seed: async (dir) => {
    await seedLegacyTask(join(dir, "dev-notes"), "2026-05-01-legacy-recovery");
    await writeFile(join(dir, "dev-notes", "my-notes.txt"), "kept by the user\n");
  } });
  try {
    await select(MAIN);
    const view = sideTab(page);
    const row = view.getByRole("region", { name: "任务" }).getByRole("button", { name: /旧版手机恢复/ });
    await expect(row).toContainText("旧版任务 · 只读", { timeout: 12_000 });
    await expect(view.getByText(/dev-notes/).first()).toBeVisible();
    await row.click();
    await expect(view.getByRole("note")).toContainText("只读");
    await expect(view.getByRole("combobox", { name: "任务状态" })).toBeDisabled();
    for (const box of await view.getByRole("checkbox").all()) await expect(box).toBeDisabled();
    const documents = view.getByRole("region", { name: "开发文档" });
    await expect(documents.getByRole("tabpanel")).toContainText("恢复前台后补齐消息。");
    await expect(documents.getByRole("button", { name: "编辑文档", exact: true })).toHaveCount(0);
    expect(existsSync(join(cwd, "dev-notes", "my-notes.txt"))).toBe(true);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("a task the agents finished waits in review until the user confirms completion", async ({ page }) => {
  let task: TaskV2Record | null = null;
  const { cwd, select } = await setup(page, { sidePanel: true, seed: (dir) => { task = finishAllSpecs(dir, seedTask(dir, "待验收任务")); } });
  try {
    expect(task!.status).toBe("review");
    await select(MAIN);
    const view = sideTab(page);
    await view.getByRole("region", { name: "任务" }).getByRole("button", { name: /待验收任务/ }).click({ timeout: 12_000 });
    await expect(view.getByRole("heading", { name: "待验收任务", level: 2 })).toBeVisible();
    await expect(view.getByText("待验收", { exact: true })).toBeVisible();
    const complete = view.getByRole("button", { name: "确认完成", exact: true });
    await expect(complete).toBeVisible();
    await complete.click();
    await expect.poll(() => (core.show(cwd, task!.id) as TaskV2Record).status).toBe("completed");
    const done = core.show(cwd, task!.id) as TaskV2Record;
    expect(done.stage).toBe("done");
    expect(done.decisions.at(-1)).toMatchObject({ kind: "confirm", by: "user" });
    await expect(view.getByText("已完成", { exact: true })).toBeVisible();
    await expect(complete).toHaveCount(0);
    await expect(view.getByRole("button", { name: "在 Pi 中继续", exact: true })).toHaveCount(0);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("the dev bundler resolves the core module required lazily by the Pi extension", async ({ request }) => {
  // lib/dev-tasks-extension.ts is imported by lib/rpc-manager.ts, which this route imports.
  const running = await request.get("/api/agent/running");
  expect(running.status()).toBeLessThan(500);
  const missing = await request.get(`/api/development-tasks?cwd=${encodeURIComponent("relative/path")}`);
  expect(missing.status()).toBe(400);
  const created = await request.post("/api/development-tasks", { data: {} });
  expect(created.status()).toBe(405);
});

test("mobile collapses the card and keeps the composer in view", async ({ page }, info) => {
  test.skip(!isMobile(info), "mobile layout only");
  const { cwd, select } = await setup(page, { seed: (dir) => { seedTask(dir, "手机任务卡片"); } });
  try {
    await select(MAIN);
    await expect(card(page)).toBeVisible({ timeout: 12_000 });
    const summary = card(page).getByRole("button", { name: /手机任务卡片 · 实施/ });
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    await expect(card(page).getByRole("button", { name: "历史任务 · 文档" })).toBeHidden();
    await expect(composer(page)).toBeInViewport();
    await summary.click();
    await expect(summary).toHaveAttribute("aria-expanded", "true");
    await expect(composer(page)).toBeInViewport();
    const bounds = await card(page).boundingBox();
    expect(bounds!.height).toBeLessThanOrEqual(page.viewportSize()!.height * 0.45);
    await page.screenshot({ path: info.outputPath("mobile-task-card.png") });

    // History opens the dev-tasks tab in the right panel overlay.
    await card(page).getByRole("button", { name: "历史任务 · 文档", exact: true }).click();
    const view = sideTab(page);
    await expect(view).toBeInViewport();
    await expect(view.getByRole("region", { name: "任务" })).toContainText("手机任务卡片");
    await expect(page.getByRole("tab", { name: /开发任务/ }).filter({ visible: true })).toHaveAttribute("aria-selected", "true");
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("at 320px the confirm bar wraps its blockers and keeps the confirm button reachable", async ({ page }, info) => {
  test.skip(!isMobile(info), "mobile layout only");
  await page.setViewportSize({ width: 320, height: 640 });
  const longTitle = "一个非常长的子 Spec 标题用来检查窄屏换行是否溢出";
  const plan = { ...PLAN, specs: [spec("storage", longTitle, "one-way", ["storage-read", "storage-write"]), spec("panel", "面板调整", "one-way", ["panel-view"], ["storage"])] };
  const { cwd, select } = await setup(page, { seed: (dir) => { seedDraft(dir, { plan, issues: [DISPUTE, { ...DISPUTE, id: "r1-second", text: "第二个分歧" }] }); } });
  try {
    await select(MAIN);
    await openCardBody(page, info);
    await card(page).getByRole("button", { name: "查看并确认", exact: true }).click();
    const view = sideTab(page);
    const blockers = view.getByRole("list", { name: "尚未满足的条件" });
    await expect(blockers.getByRole("listitem")).toHaveCount(3);
    const confirm = view.getByRole("button", { name: "确认方案", exact: true });
    await confirm.scrollIntoViewIfNeeded();
    await expect(confirm).toBeInViewport();
    const bar = blockers.locator("xpath=..");
    expect(await bar.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(await view.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    const box = await confirm.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(320);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await page.screenshot({ path: info.outputPath("confirm-320.png") });
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
