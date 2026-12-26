import { expect, test, type Page, type TestInfo } from "./support/test";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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

// React reports duplicate keys as a development console error; with duplicate keys it also appends copies of a
// section on every re-render (the task page grew a new "检查命令" section every poll). No test may produce one.
const keyWarnings = new WeakMap<Page, string[]>();
test.afterEach(({ page }) => { expect(keyWarnings.get(page) ?? [], "React key warnings").toEqual([]); });

async function setup(page: Page, options: { seed?(cwd: string): Promise<void> | void; centerTabs?: boolean; sidePanel?: boolean } = {}): Promise<Fixture> {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-web-dev-tasks-")));
  const warnings: string[] = [];
  keyWarnings.set(page, warnings);
  page.on("console", (message) => { if (/same key|unique "key" prop/i.test(message.text())) warnings.push(message.text().slice(0, 240)); });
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
    await page.addInitScript(({ key }) => { if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ tabs: [{ id: "dev-tasks", label: "任务", kind: "dev-tasks" }], activeId: "dev-tasks", open: true })); }, { key: `pi-web:right-panel-tabs:${encodeURIComponent(cwd)}` });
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

const card = (page: Page) => page.getByRole("region", { name: "Tasks", exact: true }).filter({ visible: true });
// The side tab's list section (named apart from the card region "任务").
const taskList = (scope: Page | ReturnType<Page["locator"]>) => scope.getByRole("region", { name: "Task list", exact: true });
const composer = (page: Page) => page.getByPlaceholder(COMPOSER).filter({ visible: true });
const isMobile = (info: TestInfo) => info.project.name.startsWith("mobile");
/** The dev-tasks side tab content (the side panel's own scroll root). */
const sideTab = (page: Page) => page.getByRole("button", { name: "Refresh tasks", exact: true }).filter({ visible: true }).locator("xpath=ancestor::div[1]");
async function openCardBody(page: Page, info: TestInfo) {
  if (!isMobile(info)) return;
  // The card arrives with the first records read; checking before then left it collapsed.
  await expect(card(page)).toBeVisible({ timeout: 12_000 });
  // The summary toggle is the card's first button; the body has other collapsed controls (e.g. 各环节模型).
  const summary = card(page).getByRole("button", { expanded: false }).first();
  if (await summary.count()) await summary.click();
}

/** Records whether the "task moved or deleted" text is ever rendered, however briefly. */
async function watchMissingTask(page: Page) {
  await page.evaluate(() => {
    const flag = window as unknown as { __devTaskMissingSeen?: boolean };
    flag.__devTaskMissingSeen = false;
    const check = () => { if (document.body.textContent?.includes("Task moved or deleted")) flag.__devTaskMissingSeen = true; };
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

// ---- Pipeline seeding (phase 2): real core transitions, real git worktrees and check runs ----

const gitops = createRequire(__filename)("../server/dev-tasks/gitops.cjs");
const runner = createRequire(__filename)("../server/dev-tasks/run.cjs");
const CHECKS = { baseline: ["echo 'baseline: 3 tests failing on main' >&2; exit 3"], test: "node --test {files}", postMerge: [] };
type Worktree = { path: string; branch: string; baseSha: string };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
/** A confirmed task locked to `main` of a fresh repository in `cwd`, as the confirm route would lock it. */
function seedPipelineTask(cwd: string): TaskV2Record {
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "init");
  const draft = seedDraft(cwd, { issues: [], plan: { ...PLAN, checks: CHECKS } });
  return core.confirmDraft(cwd, draft.id, draft.version, { approvedTestCases: { storage: true }, targetBranch: "main", targetPath: cwd });
}
/** Applies pipeline events to one spec in order, each against the latest version. */
function advance(cwd: string, task: TaskV2Record, specId: string, events: [string, Record<string, unknown>?][]): TaskV2Record {
  return events.reduce((current, [event, data]) => core.transition(cwd, current.id, current.version, specId, event, data), task);
}
const createWorktree = (cwd: string, task: TaskV2Record, specId: string): Worktree => gitops.createSpecWorktree({ repoRoot: cwd, targetBranch: "main", taskId: task.id, specId });
const ended = (jobId: string): [string, Record<string, unknown>] => ["job_ended", { jobId, status: "completed" }];
/** storage: prepared in a real worktree, through the test gate, implemented; `implement-1` is still running. */
function seedImplementing(cwd: string): { task: TaskV2Record; worktree: Worktree } {
  let task = advance(cwd, seedPipelineTask(cwd), "storage", [["prepare_started"]]);
  const worktree = createWorktree(cwd, task, "storage");
  task = advance(cwd, task, "storage", [
    ["prepared", { worktree }],
    ["dispatched", { role: "implementer", phase: "tests", jobId: "tests-1" }], ended("tests-1"),
    ["red_verified", { redSha: worktree.baseSha, redExit: 1, redLog: "specs/storage/checks/001-test.log" }],
    ["dispatched", { role: "codeReviewer", phase: "test_review", jobId: "test-review-1" }], ended("test-review-1"),
    ["test_review_recorded", { passed: true }],
    ["dispatched", { role: "implementer", phase: "implement", jobId: "implement-1" }],
  ]);
  return { task, worktree };
}
/** storage: both review axes passed; as a one-way spec it now waits for the user's approval. */
function seedAwaitingApproval(cwd: string): { task: TaskV2Record; worktree: Worktree } {
  const { task, worktree } = seedImplementing(cwd);
  return { worktree, task: advance(cwd, task, "storage", [
    ended("implement-1"),
    // The tests passed on the reviewed commit (the green check), and the reviewer reviewed that commit.
    ["green_verified", { greenSha: worktree.baseSha, greenLog: "specs/storage/checks/002-green.log", exit: 0 }],
    ["dispatched", { role: "codeReviewer", phase: "code_review", jobId: "review-1", headSha: worktree.baseSha }], ended("review-1"),
    ["code_review_recorded", { jobId: "review-1", specAxis: "pass", standardsAxis: "pass", issues: [] }],
  ]) };
}
/** Removes the project and the spec worktrees beside it. */
async function removeProject(cwd: string) {
  await rm(`${cwd}-worktrees`, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
}

test.afterEach(async ({ page }, info) => {
  if (info.status !== info.expectedStatus) await page.screenshot({ path: info.outputPath("failure.png"), fullPage: true }).catch(() => {});
});

test("card appears only in the owning Pi chat, from alignment onward", async ({ page }, info) => {
  let draft: DraftRecord | null = null;
  const { cwd, select, launches, agentPosts } = await setup(page, { centerTabs: true, seed: (dir) => { draft = seedDraft(dir, { until: "aligning" }); } });
  try {
    const firstRead = page.waitForResponse((response) => response.url().includes("/api/development-tasks?cwd="));
    await select(MAIN);
    await firstRead;
    // The card shows from alignment on, with the flow at its first step.
    await expect(card(page)).toBeVisible({ timeout: 12_000 });
    await openCardBody(page, info);
    await expect(card(page).getByRole("list", { name: "Workflow" }).locator("[aria-current=step]")).toContainText("Alignment");
    // The dock's 任务 icon is the only task button: no toolbar Tasks button.
    await expect(page.getByRole("button", { name: /^Tasks$/ }).and(page.locator(":not([data-dock-item])"))).toHaveCount(0);

    // Planning → reviewing: the card follows the draft on its own poll.
    let current = core.setDraftState(cwd, draft!.id, draft!.version, "planning");
    writeFileSync(join(cwd, "dev-tasks", "drafts", current.id, "plan.json"), JSON.stringify(PLAN));
    current = core.setDraftState(cwd, current.id, current.version, "reviewing");
    await expect(card(page)).toBeVisible({ timeout: 12_000 });
    await openCardBody(page, info);
    await expect(card(page).getByRole("list", { name: "Workflow" }).locator("[aria-current=step]")).toContainText("Plan review", { timeout: 12_000 });
    await expect(card(page)).toContainText("存储迁移");
    await expect(card(page)).toContainText("In review");

    current = core.recordReview(cwd, current.id, current.version, { round: 1, verdicts: [], replies: [], issues: [DISPUTE] });
    core.planReady(cwd, current.id, current.version);
    await expect(card(page).getByRole("button", { name: "Review and confirm", exact: true })).toBeVisible({ timeout: 12_000 });
    await expect(card(page)).toContainText("Plan needs your confirmation (1 to resolve)");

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
    await expect(page.getByRole("button", { name: /^Tasks$/ }).and(page.locator(":not([data-dock-item])"))).toHaveCount(0);
    expect(launches).toEqual([]);
    expect(agentPosts.filter((post) => post.type === "prompt")).toEqual([]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

// ---- The chat dock above the Pi composer: the task module's icon and menu ----

const dockIcon = (page: Page) => page.getByTestId("dev-task-dock").filter({ visible: true });
const dockMenu = (page: Page) => page.getByTestId("dev-task-dock-menu");
const dockNew = (page: Page) => dockMenu(page).getByTestId("dev-task-dock-new");
const dockHistory = (page: Page) => dockMenu(page).getByTestId("dev-task-dock-history");
const sidePanelOpen = (page: Page) => page.getByRole("button", { name: "Refresh tasks", exact: true }).filter({ visible: true });
async function openDockMenu(page: Page) {
  await dockIcon(page).click();
  await expect(dockMenu(page)).toBeVisible();
}

test("the dock shows the Tasks icon with its tooltip above the Pi composer, and not in Claude/Codex chats", async ({ page }) => {
  const { cwd, select, launches, agentPosts } = await setup(page, { centerTabs: true });
  try {
    await select(MAIN);
    const dock = page.getByTestId("chat-dock").filter({ visible: true });
    await expect(dockIcon(page)).toHaveAccessibleName("Tasks");
    // One icon per module, in registry order (lib/chat-dock-items.ts).
    expect(await dock.locator("[data-dock-item]").evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.dockItem))).toEqual(["task"]);
    await dockIcon(page).focus();
    await expect(page.getByTestId("chat-dock-tooltip")).toHaveText("Tasks");
    const dockBox = (await dock.boundingBox())!;
    const inputBox = (await composer(page).boundingBox())!;
    expect(dockBox.y + dockBox.height).toBeLessThanOrEqual(inputBox.y);
    expect(inputBox.y - (dockBox.y + dockBox.height)).toBeLessThan(80);
    expect(dockBox.height).toBeLessThanOrEqual(40);
    // Showing the dock creates no records.
    expect(existsSync(join(cwd, "dev-tasks"))).toBe(false);

    const tabs = page.getByRole("tablist", { name: "Workspace tabs", exact: true }).filter({ visible: true });
    for (const label of ["New Claude chat", "New Codex chat"]) {
      await tabs.getByRole("tab", { name: label }).click();
      await expect(page.getByPlaceholder(COMPOSER).filter({ visible: true })).toHaveCount(0);
      await expect(page.getByTestId("chat-dock").filter({ visible: true })).toHaveCount(0);
    }
    expect(launches).toEqual([]);
    expect(agentPosts.filter((post) => post.type === "prompt")).toEqual([]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("the Tasks icon opens its menu above it; arrows move, Escape closes and returns focus", async ({ page }) => {
  const { cwd, select } = await setup(page);
  try {
    await select(MAIN);
    await openDockMenu(page);
    await expect(dockMenu(page)).toHaveAttribute("role", "menu");
    await expect(dockMenu(page).getByRole("menuitem")).toHaveCount(2);
    await expect(dockNew(page)).toContainText("New task");
    await expect(dockHistory(page)).toContainText("Task history and documents");
    const menuBox = (await dockMenu(page).boundingBox())!;
    const iconBox = (await dockIcon(page).boundingBox())!;
    expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(iconBox.y);
    await expect(dockIcon(page)).toHaveAttribute("aria-expanded", "true");
    await expect(dockIcon(page)).toHaveAttribute("aria-haspopup", "menu");
    const menuId = await dockMenu(page).getAttribute("id");
    expect(menuId).toBeTruthy();
    await expect(dockIcon(page)).toHaveAttribute("aria-controls", menuId!);

    await expect(dockNew(page)).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(dockHistory(page)).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(dockNew(page)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dockMenu(page)).toHaveCount(0);
    await expect(dockIcon(page)).toBeFocused();
    await expect(dockIcon(page)).toHaveAttribute("aria-expanded", "false");
    await expect(dockIcon(page)).not.toHaveAttribute("aria-controls");

    // Tab and Shift+Tab inside the menu close it and return to the icon.
    for (const key of ["Tab", "Shift+Tab"]) {
      await page.keyboard.press("ArrowUp");
      await expect(dockNew(page)).toBeFocused();
      await page.keyboard.press(key);
      await expect(dockMenu(page)).toHaveCount(0);
      await expect(dockIcon(page)).toBeFocused();
    }
    // The only icon is the one tabbable stop; Left/Right/Home/End keep focus on it.
    await expect(dockIcon(page)).toHaveAttribute("tabindex", "0");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Home");
    await expect(dockIcon(page)).toBeFocused();

    // ArrowUp on the icon opens it too; a click outside closes it.
    await page.keyboard.press("ArrowUp");
    await expect(dockNew(page)).toBeFocused();
    await page.mouse.click(5, 5);
    await expect(dockMenu(page)).toHaveCount(0);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("New task installs the project's Skill and prepends the planning prompt to the typed text without sending", async ({ page }, info) => {
  const { cwd, select, launches, agentPosts } = await setup(page);
  try {
    await select(MAIN);
    await composer(page).fill("我已经写的需求");
    const setups: unknown[] = [];
    page.on("request", (request) => { if (request.url().endsWith("/api/development-tasks") && request.method() === "PATCH") setups.push(request.postDataJSON()); });
    await openDockMenu(page);
    await dockNew(page).click();
    await expect(dockMenu(page)).toHaveCount(0);
    await expect(composer(page)).toHaveValue(/^请使用 development-tasks Skill[\s\S]*dev_task_draft_start[\s\S]*\n\n我已经写的需求$/);
    await expect(composer(page)).toBeFocused();
    expect(setups).toEqual([{ action: "setup", cwd }]);
    await expect(page.getByTestId("chat-dock-note")).toHaveCount(0);
    expect(existsSync(join(cwd, "dev-tasks", "SKILL.md"))).toBe(true);
    expect(existsSync(join(cwd, "dev-tasks", "task.cjs"))).toBe(true);
    await expect(sidePanelOpen(page)).toHaveCount(0);
    expect(launches).toEqual([]);
    expect(agentPosts.filter((post) => post.type === "prompt")).toEqual([]);
    if (isMobile(info)) await page.screenshot({ path: info.outputPath("dock-new.png") });
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("the dock menu stays inside the chat column and above the sidebar, open or collapsed", async ({ page }, info) => {
  const { cwd, select } = await setup(page);
  const check = async () => {
    await openDockMenu(page);
    const menu = dockMenu(page);
    await expect(menu).toBeVisible();
    const box = (await menu.boundingBox())!;
    const dock = page.getByTestId("chat-dock").filter({ visible: true });
    const column = await dock.evaluate(element => {
      const rect = (element.closest(".pi-mobile-actions") ?? element).getBoundingClientRect();
      return { x: rect.x, width: rect.width };
    });
    expect(box.x).toBeGreaterThanOrEqual(column.x - 1);
    expect(box.x + box.width).toBeLessThanOrEqual(column.x + column.width + 1);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()?.width ?? 0);
    const hit = await menu.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + 12);
      return !!top && element.contains(top);
    });
    expect(hit).toBe(true);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  };
  try {
    if (isMobile(info)) await page.setViewportSize({ width: 320, height: 640 });
    await select(MAIN);
    await check();
    if (!isMobile(info)) {
      await page.getByRole("button", { name: "Hide sidebar" }).first().click();
      await check();
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("New task keeps an image already attached to the composer", async ({ page }) => {
  const { cwd, select } = await setup(page);
  try {
    await select(MAIN);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    await page.locator('input[type="file"][accept="image/*"]').first().setInputFiles({ name: "pixel.png", mimeType: "image/png", buffer: png });
    const images = page.locator('img[src^="data:image/png"], img[src^="blob:"]').filter({ visible: true });
    await expect(images).toHaveCount(1);
    await composer(page).fill("文字");
    await openDockMenu(page);
    await dockNew(page).click();
    await expect(composer(page)).toHaveValue(/^请使用 development-tasks Skill[\s\S]*\n\n文字$/);
    await expect(images).toHaveCount(1);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("New task shows the server's refusal under the dock and inserts nothing", async ({ page }) => {
  const { cwd, select, agentPosts } = await setup(page);
  try {
    await page.route((url) => url.pathname === "/api/development-tasks", (route) => route.request().method() === "PATCH"
      ? route.fulfill({ status: 403, json: { error: "目录未授权：请先打开这个项目" } })
      : route.fallback());
    await select(MAIN);
    await composer(page).fill("保留的文字");
    await openDockMenu(page);
    await dockNew(page).click();
    await expect(page.getByTestId("chat-dock-note")).toHaveText("目录未授权：请先打开这个项目");
    await expect(composer(page)).toHaveValue("保留的文字");
    await openDockMenu(page);
    await expect(dockNew(page)).not.toHaveAttribute("aria-disabled", "true");
    expect(agentPosts.filter((post) => post.type === "prompt")).toEqual([]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("New task is disabled with its reason while the chat has an open task or draft; the icon badges waiting items", async ({ page }) => {
  const { cwd, select } = await setup(page, { seed: (dir) => { seedDraft(dir, { title: "待确认的草稿", main: OTHER }); seedTask(dir, "进行中的任务"); } });
  try {
    await select(MAIN);
    await openDockMenu(page);
    await expect(dockNew(page)).toHaveAttribute("aria-disabled", "true", { timeout: 12_000 });
    await expect(dockMenu(page).getByTestId("dev-task-dock-header")).toContainText("进行中的任务");
    await expect(dockMenu(page).getByTestId("dev-task-dock-header")).toContainText("Implement");
    await expect(dockNew(page)).toHaveAccessibleDescription("This chat already has an active task “进行中的任务”");
    await expect(dockNew(page)).toContainText("This chat already has an active task “进行中的任务”");
    // Selecting a disabled entry does nothing.
    const before = await composer(page).inputValue();
    await expect(dockNew(page)).toBeDisabled();
    await dockNew(page).click({ force: true });
    await expect(dockMenu(page)).toBeVisible();
    await expect(composer(page)).toHaveValue(before);
    await page.keyboard.press("Escape");

    // OTHER owns the draft awaiting confirmation: one waiting item badges the icon.
    await select(OTHER);
    await expect(dockIcon(page)).toHaveAccessibleDescription("1 items need your attention", { timeout: 12_000 });
    await expect(dockIcon(page)).toContainText("1");
    await openDockMenu(page);
    await expect(dockNew(page)).toHaveAccessibleDescription("This chat already has an active task “待确认的草稿”");
    await expect(dockMenu(page).getByTestId("dev-task-dock-header")).toContainText("Needs attention 1");
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("finished tasks are archived out of the list, restored, and deleted for good; open tasks cannot be", async ({ page }) => {
  let finished: TaskV2Record | null = null;
  const { cwd, select } = await setup(page, { seed: (dir) => {
    const old = seedTask(dir, "已经取消的旧任务");
    finished = core.cancelTask(dir, old.id, old.version, "不做了") as TaskV2Record;
  } });
  try {
    await select(MAIN);
    await openDockMenu(page);
    await dockHistory(page).click();
    const view = sideTab(page);
    const list = taskList(view);
    await expect(list).toContainText("已经取消的旧任务");
    // Archive hides it from the list and keeps it under 已归档.
    await list.getByRole("button", { name: "Archive task 已经取消的旧任务" }).click();
    await expect(list).not.toContainText("已经取消的旧任务");
    await expect.poll(() => Boolean((core.show(cwd, finished!.id) as TaskV2Record).archivedAt)).toBe(true);
    const archived = view.getByLabel("Archived tasks");
    await archived.getByText(/^Archived \(1\)/).click();
    await expect(archived).toContainText("已经取消的旧任务");
    // Restore brings it back.
    await archived.getByRole("button", { name: "Restore task 已经取消的旧任务" }).click();
    await expect(list).toContainText("已经取消的旧任务");
    await expect(view.getByLabel("Archived tasks")).toHaveCount(0);
    // Delete is permanent, asks first, and only exists for archived tasks.
    await list.getByRole("button", { name: "Archive task 已经取消的旧任务" }).click();
    await view.getByLabel("Archived tasks").getByText(/^Archived \(1\)/).click();
    page.once("dialog", (dialog) => { expect(dialog.message()).toContain("cannot be undone"); void dialog.dismiss(); });
    await view.getByRole("button", { name: "Delete task 已经取消的旧任务" }).click();
    expect(existsSync(join(cwd, "dev-tasks", finished!.id))).toBe(true);
    page.once("dialog", (dialog) => { void dialog.accept(); });
    await view.getByRole("button", { name: "Delete task 已经取消的旧任务" }).click();
    await expect.poll(() => existsSync(join(cwd, "dev-tasks", finished!.id))).toBe(false);
    await expect(view.getByLabel("Archived tasks")).toHaveCount(0);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("the plan view names the sub-agent pipeline, its target branch and which specs can run together", async ({ page }, info) => {
  const parallel = { ...PLAN, specs: [spec("storage", "存储迁移", "two-way", ["storage-read"]), spec("panel", "面板调整", "two-way", ["panel-view"]), spec("wiring", "接线", "two-way", ["wiring-all"], ["storage", "panel"])] };
  const { cwd, select } = await setup(page, { seed: (dir) => {
    git(dir, "init", "-q", "-b", "main");
    git(dir, "commit", "-q", "--allow-empty", "-m", "init");
    seedDraft(dir, { issues: [], plan: { ...parallel, checks: CHECKS } });
  } });
  try {
    await select(MAIN);
    await composer(page).fill("我的草稿");
    await openCardBody(page, info);
    await card(page).getByRole("button", { name: "Review and confirm", exact: true }).click();
    const note = sideTab(page).getByRole("note", { name: "Implementation" });
    await expect(note).toContainText("Subagent pipeline");
    await expect(note).toContainText("target branch main");
    await expect(note.getByRole("list", { name: "Execution batches" }).getByRole("listitem")).toHaveText([
      "Batch 1 (parallel) · 存储迁移, 面板调整", "Batch 2 · 接线",
    ]);
    // Where the specs run: worktrees by default; with parallel specs the main workspace is not the recommended one.
    const workspace = sideTab(page).getByRole("group", { name: "Implementation environment" });
    await expect(workspace.getByRole("radio", { name: /Isolated worktree/ })).toBeChecked();
    await expect(workspace).not.toContainText("Recommended");
    await expect(workspace).toContainText("will run sequentially instead");
    await workspace.getByRole("radio", { name: /Main workspace/ }).check();
    await sideTab(page).getByRole("button", { name: "Confirm plan", exact: true }).click();
    await expect.poll(() => (list(cwd).tasks[0] as TaskV2Record | undefined)?.workspace).toBe("main");
    expect((list(cwd).tasks[0] as TaskV2Record).decisions.find((item) => item.kind === "confirm")!.detail).toContain("实施环境：主工作区");
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("the person switches Hands-off on for a draft once the alignment is clear, and for a running task, and can switch it off", async ({ page }) => {
  let draft: DraftRecord | null = null;
  let task: TaskV2Record | null = null;
  const { cwd, select } = await setup(page, { seed: (dir) => {
    draft = seedDraft(dir, { until: "aligning", title: "对齐完的需求", main: OTHER });
    task = seedTask(dir, "已经确认的任务");
  } });
  try {
    await select(MAIN);
    await openDockMenu(page);
    await dockHistory(page).click();
    const view = sideTab(page);
    // The draft's page: the switch is there with what it covers and what it never does.
    await taskList(view).getByRole("button", { name: /对齐完的需求/ }).click();
    const draftSwitch = view.getByRole("switch", { name: "Hands-off" });
    await expect(view.getByText(/never runs git push/)).toBeVisible();
    await expect(draftSwitch).not.toBeChecked();
    await draftSwitch.click();
    await expect(draftSwitch).toBeChecked();
    await expect.poll(() => (core.loadDraft(cwd, draft!.id) as DraftRecord).autonomy).toBe("hands-off");
    await draftSwitch.click();
    await expect(draftSwitch).not.toBeChecked();
    await expect.poll(() => (core.loadDraft(cwd, draft!.id) as DraftRecord).autonomy).toBeUndefined();
    // A running task: the switch is on the task's page and records the decision both ways.
    await view.getByRole("button", { name: "Back to tasks" }).click();
    await taskList(view).getByRole("button", { name: /已经确认的任务/ }).click();
    const taskSwitch = view.getByRole("switch", { name: "Hands-off" });
    await taskSwitch.click();
    await expect(taskSwitch).toBeChecked();
    await expect.poll(() => (core.show(cwd, task!.id) as TaskV2Record).autonomy).toBe("hands-off");
    expect((core.show(cwd, task!.id) as TaskV2Record).decisions.at(-1)).toMatchObject({ kind: "autonomy", by: "user" });
    await taskSwitch.click();
    await expect(taskSwitch).not.toBeChecked();
    await expect.poll(() => (core.show(cwd, task!.id) as TaskV2Record).autonomy).toBeUndefined();
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("the card and the task page say whether the task is running, stopped or idle, with the last record and the progress", async ({ page }, info) => {
  let task: TaskV2Record | null = null;
  const { cwd, select } = await setup(page, { seed: (dir) => {
    task = seedTask(dir, "要看进展的任务");
    // Quiet for half an hour: the record's own clock decides, not the page's.
    const file = join(dir, "dev-tasks", task.id, "task.json");
    const raw = JSON.parse(readFileSync(file, "utf8"));
    raw.updatedAt = new Date(Date.now() - 30 * 60_000).toISOString();
    writeFileSync(file, JSON.stringify(raw, null, 2));
  } });
  try {
    await select(MAIN);
    await expect(card(page)).toBeVisible({ timeout: 12_000 });
    await openCardBody(page, info);
    const state = card(page).getByTestId("dev-task-run-state");
    await expect(state).toContainText("Idle for 30 min. May be stalled.");
    await expect(state).toContainText("Last update · 30 min ago");
    await expect(state).toContainText(/Spec 0\/\d+ · Steps 0\/\d+/);
    await expect(state).toContainText("Auto-advance resumes");
    // The nudge asks the server to wake the main chat (the e2e server never delivers wakes) and reports no error.
    await state.getByRole("button", { name: "Continue task" }).click();
    await expect(card(page).getByRole("alert")).toHaveCount(0);
    // Pausing explains the silence instead.
    await controlsOf(page).getByRole("button", { name: "Pause", exact: true }).click();
    await expect(state).toContainText("Paused (paused by you)");
    await expect(state.getByRole("button", { name: "Continue task" })).toHaveCount(0);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("an open task has no archive button", async ({ page }) => {
  const { cwd, select } = await setup(page, { seed: (dir) => { seedTask(dir, "进行中的任务"); } });
  try {
    await select(MAIN);
    await openDockMenu(page);
    await dockHistory(page).click();
    const list = taskList(sideTab(page));
    await expect(list).toContainText("进行中的任务");
    await expect(list.getByRole("button", { name: /^Archive task/ })).toHaveCount(0);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("Task history and documents opens the task tab in the right panel", async ({ page }) => {
  const { cwd, select } = await setup(page, { seed: (dir) => { seedTask(dir, "历史里的任务"); } });
  try {
    await select(MAIN);
    await expect(sidePanelOpen(page)).toHaveCount(0);
    await openDockMenu(page);
    await dockHistory(page).click();
    await expect(dockMenu(page)).toHaveCount(0);
    const view = sideTab(page);
    await expect(view).toBeInViewport();
    await expect(taskList(view)).toContainText("历史里的任务");
    await expect(page.getByRole("tab", { name: /^Tasks$/ }).filter({ visible: true })).toHaveAttribute("aria-selected", "true");
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("at 320px the icon row and its menu fit the viewport and keep the composer in view", async ({ page }, info) => {
  test.skip(!isMobile(info), "mobile layout only");
  await page.setViewportSize({ width: 320, height: 640 });
  const { cwd, select } = await setup(page, { seed: (dir) => { seedTask(dir, "一个很长很长的窄屏任务标题用来检查菜单里的截断与换行"); } });
  try {
    await select(MAIN);
    await expect(dockIcon(page)).toBeInViewport();
    await openDockMenu(page);
    await expect(dockNew(page)).toHaveAttribute("aria-disabled", "true", { timeout: 12_000 });
    const box = (await dockMenu(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(await dockMenu(page).evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await expect(composer(page)).toBeInViewport();
    await page.screenshot({ path: info.outputPath("dock-320.png") });
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("confirmation requires one-way approvals, then tells the person the main chat continues by itself", async ({ page }, info) => {
  const { cwd, select, agentPosts, launches } = await setup(page, { seed: (dir) => { seedDraft(dir, { plan: { ...PLAN, checks: { ...CHECKS, linkDependencies: false } } }); } });
  try {
    await select(MAIN);
    await composer(page).fill("我的草稿");
    await openCardBody(page, info);
    await card(page).getByRole("button", { name: "Review and confirm", exact: true }).click();
    const view = sideTab(page);
    await expect(view.getByRole("heading", { name: "消息恢复改造", level: 2 })).toBeVisible();
    // The industry terms stay, and a click explains them (a disclosure, so touch screens need no hover).
    await view.getByText("What are one-way and two-way doors?").first().click();
    await expect(view.getByText(/One-way changes are hard to undo/)).toBeVisible();
    await expect(view.getByText(/Two-way changes can be reversed/)).toBeVisible();
    // The temporary project is not a Git repository: the plan view says there will be no sub-agents.
    await expect(view.getByRole("note", { name: "Implementation" })).toContainText("Main agent in the main workspace (no subagents or parallelism)");
    // The confirm view shows how dependencies reach the spec worktrees (checks.linkDependencies).
    await expect(view.getByRole("table", { name: "Check commands" })).toContainText("Skip linking the main workspace’s node_modules and install in the worktree");
    const blockers = view.getByRole("list", { name: "Unmet requirements" });
    const confirm = view.getByRole("button", { name: "Confirm plan", exact: true });
    await expect(blockers).toContainText("“存储迁移” is one-way. Confirm its acceptance criteria first");
    // The dispute needs no typing: its recommended answer is already filled in and selected.
    await expect(blockers).not.toContainText("Disputes");
    const options = view.getByRole("radiogroup", { name: "Resolution for r1-limit" });
    await expect(options.getByRole("radio", { name: /Apply the review feedback during implementation.*Recommended/ })).toBeChecked();
    await expect(view.getByRole("textbox", { name: /Your decision/ })).toHaveValue(/^Apply the review feedback during implementation — 迁移失败时没有回退方案/);
    // Picking another option rewrites the text; clearing it makes the ruling missing again.
    await options.getByRole("radio", { name: /Keep the plan and accept the risk/ }).check();
    await expect(view.getByRole("textbox", { name: /Your decision/ })).toHaveValue(/^Keep the plan and accept the risk/);
    await view.getByRole("textbox", { name: /Your decision/ }).fill("");
    await expect(blockers).toContainText("unresolved disputes");
    await expect(confirm).toBeDisabled();

    // The person approves what the spec delivers (its acceptance criteria), not its machine-facing test cases.
    await expect(view.getByRole("heading", { name: /存储迁移/ })).toBeVisible();
    await expect(view.getByText("Expected results (1)").first()).toBeVisible();
    await view.getByRole("checkbox", { name: "Confirm acceptance criteria 存储迁移" }).check();
    await expect(blockers).not.toContainText("存储迁移");
    // Raising the two-way spec to one-way makes its approval mandatory too.
    await view.getByRole("combobox", { name: "面板调整 Door" }).selectOption("one-way");
    await expect(blockers).toContainText("“面板调整” is one-way. Confirm its acceptance criteria first");
    await view.getByRole("checkbox", { name: "Confirm acceptance criteria 面板调整" }).check();
    await view.getByRole("textbox", { name: /Your decision/ }).fill("先补回退脚本再迁移");
    await expect(blockers).toHaveCount(0);
    await expect(confirm).toBeEnabled();
    await watchMissingTask(page);
    await confirm.click();

    await expect.poll(() => list(cwd).tasks.length).toBe(1);
    const task = list(cwd).tasks[0] as TaskV2Record;
    // The tab opens the new task without flashing "moved or deleted" from the pre-confirmation list
    // (phones close the panel to show the composer, so only desktop sees the task view itself).
    if (!isMobile(info)) await expect(view.getByRole("region", { name: "Spec 存储迁移" })).toBeVisible();
    else await expect(composer(page)).toHaveValue("我的草稿");
    expect(await sawMissingTask(page)).toBe(false);
    expect(task.schemaVersion).toBe(2);
    expect(task.mainSession).toEqual({ engine: "pi", id: MAIN });
    expect(task.specs.map((item) => [item.id, item.door, item.doorSetBy])).toEqual([["storage", "one-way", "ai"], ["panel", "one-way", "user"], ["docs", "two-way", "ai"]]);
    // The documentation sub-spec the server appends for a full plan with docs (phase 4).
    expect(task.specs.at(-1)).toMatchObject({ kind: "docs", dependsOn: ["storage", "panel"] });
    expect(task.decisions.map((item) => item.kind)).toEqual(["tests", "door", "tests", "ruling", "confirm"]);
    expect(task.decisions.every((item) => item.by === "user")).toBe(true);
    expect(task.decisions.find((item) => item.kind === "ruling")!.detail).toContain("先补回退脚本再迁移");
    expect(existsSync(join(cwd, "dev-tasks", task.id, "specs", "storage", "spec.md"))).toBe(true);

    // Auto-advance woke the main chat server-side: no continuation prompt is put in front of the draft.
    await expect(composer(page)).toHaveValue("我的草稿");
    await expect(composer(page)).toBeInViewport();
    await openCardBody(page, info);
    await expect(card(page).getByRole("list", { name: "Workflow" }).locator("[aria-current=step]")).toContainText("Implement", { timeout: 12_000 });
    expect(agentPosts.filter((post) => post.type === "prompt")).toEqual([]);
    expect(launches).toEqual([]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("confirming from the tab inserts the continuation into the task's main chat while another chat is selected", async ({ page }, info) => {
  test.skip(isMobile(info), "the sidebar session switch is a desktop layout");
  const { cwd, select, agentPosts } = await setup(page, { seed: (dir) => { seedDraft(dir, { issues: [] }); } });
  try {
    await select(MAIN);
    await card(page).getByRole("button", { name: "Review and confirm", exact: true }).click();
    const view = sideTab(page);
    await expect(view.getByRole("heading", { name: "消息恢复改造", level: 2 })).toBeVisible();
    // Switch the chat to the other session; the tab stays on the draft.
    await page.getByText("另一个聊天", { exact: true }).first().click();
    await expect(page).toHaveURL(new RegExp(`session=${OTHER}`));
    await expect(page.getByText("另一个聊天的回复", { exact: true })).toBeVisible();
    await composer(page).fill("另一个聊天的草稿");
    await expect(card(page)).toHaveCount(0);

    await view.getByRole("checkbox", { name: "Confirm acceptance criteria 存储迁移" }).check();
    await view.getByRole("button", { name: "Confirm plan", exact: true }).click();
    // Auto-advance is on: the server woke the main chat (the e2e server disables wake delivery), so the chat opens
    // to be watched but no prompt is prepared for the person to send.
    await expect(page).toHaveURL(new RegExp(`session=${MAIN}`));
    await expect(page.getByText("主聊天的回复", { exact: true })).toBeVisible();
    await expect(composer(page)).toHaveValue("");
    await expect(view.getByRole("status").filter({ hasText: "Implementation starts automatically in the main chat" })).toBeVisible();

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
    await card(page).getByRole("button", { name: "Review and confirm", exact: true }).click();
    const view = sideTab(page);
    await view.getByRole("checkbox", { name: "Confirm acceptance criteria 存储迁移" }).check();
    await view.getByRole("textbox", { name: /Your decision/ }).fill("保留旧格式一个版本");

    // Another device changes the draft's roles: its version moves on under the open view.
    core.setDraftRoles(cwd, draft!.id, draft!.version, { reviewer: { provider: "anthropic", model: "opus-e2e", thinkingLevel: "high" } });
    const banner = view.getByRole("alert").filter({ hasText: "Plan updated. Reload and check the changes." });
    await expect(banner).toBeVisible({ timeout: 12_000 });
    await expect(view.getByRole("checkbox", { name: "Confirm acceptance criteria 存储迁移" })).toBeChecked();
    await expect(view.getByRole("textbox", { name: /Your decision/ })).toHaveValue("保留旧格式一个版本");

    // A confirm with the old version is refused (409) and explained in the same banner.
    await view.getByRole("button", { name: "Confirm plan", exact: true }).click();
    await expect(banner).toBeVisible();
    expect(list(cwd).tasks).toEqual([]);

    await banner.getByRole("button", { name: "Reload", exact: true }).click();
    await expect(banner).toHaveCount(0);
    await expect(view.getByRole("checkbox", { name: "Confirm acceptance criteria 存储迁移" })).toBeChecked();
    await expect(view.getByRole("textbox", { name: /Your decision/ })).toHaveValue("保留旧格式一个版本");
    await view.getByRole("button", { name: "Confirm plan", exact: true }).click();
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
    await card(page).getByRole("button", { name: "Review and confirm", exact: true }).click();
    const view = sideTab(page);
    await view.getByRole("checkbox", { name: "Confirm acceptance criteria 存储迁移" }).check();
    core.abandonDraft(cwd, draft!.id, draft!.version);
    const banner = view.getByRole("alert").filter({ hasText: "Plan updated" });
    await expect(banner).toBeVisible({ timeout: 12_000 });
    await banner.getByRole("button", { name: "Reload", exact: true }).click();
    const gone = view.getByRole("alert").filter({ hasText: "Draft no longer exists" });
    await expect(gone).toContainText("Your selections and decisions were not submitted");
    await expect(view.getByRole("button", { name: "Confirm plan", exact: true })).toBeDisabled();
    await gone.getByRole("button", { name: "Back to tasks", exact: true }).click();
    await expect(taskList(view)).toContainText("Tasks appear here once you agree on requirements and confirm a plan in the main Pi chat.");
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
    // Only the author is configured here (the others follow the chat): the summary says so without opening the list.
    await expect(card(page).getByTestId("flow-models-summary")).toHaveText("1 stage customized");
    await card(page).getByRole("button", { name: "Models by stage" }).click();
    const chip = (role: string) => card(page).locator(`[data-role="${role}"]`);
    await expect(chip("author")).toContainText("GPT 5.6 Sol · high");
    await expect(chip("reviewer")).toContainText("Main chat");
    await expect(chip("implementer")).toContainText("Main chat");
    // The reviewer follows the chat (gpt-5.6-sol · medium), the author uses high: independent.
    const warning = card(page).getByRole("note");
    await expect(warning).toHaveCount(0);

    await chip("author").click();
    const editor = card(page).getByRole("group", { name: "Role models" });
    await editor.getByRole("combobox", { name: "Plan author model" }).selectOption({ label: "Use main chat" });
    // Both roles now follow the same main chat model.
    await expect(warning).toHaveText("The author and reviewer share a model and reasoning level. Their assessments may be less independent.");
    await editor.getByRole("combobox", { name: "Plan author model" }).selectOption({ label: "Opus E2E · anthropic" });
    await expect(warning).toHaveCount(0);
    await card(page).getByRole("button", { name: "Save", exact: true }).click();
    await expect(card(page).getByRole("status")).toHaveText("Saved");
    await expect.poll(() => core.loadDraft(cwd, draft!.id).roles).toMatchObject({
      author: { provider: "anthropic", model: "opus-e2e", thinkingLevel: "medium" },
      reviewer: null, implementer: null, codeReviewer: null,
    });

    await chip("reviewer").click();
    await editor.getByRole("combobox", { name: "Plan review model" }).selectOption({ label: "Opus E2E · anthropic" });
    await expect(warning).toBeVisible();
    await editor.getByRole("combobox", { name: "Plan review reasoning effort" }).selectOption("high");
    await expect(warning).toHaveCount(0);
    await card(page).getByRole("button", { name: "Save", exact: true }).click();
    await expect(card(page).getByRole("status")).toHaveText("Saved");
    await expect.poll(() => core.loadDraft(cwd, draft!.id).roles).toMatchObject({
      author: { provider: "anthropic", model: "opus-e2e", thinkingLevel: "medium" },
      reviewer: { provider: "anthropic", model: "opus-e2e", thinkingLevel: "high" },
    });
    await expect(chip("reviewer")).toContainText("Opus E2E · high");

    await chip("reviewer").click();
    await card(page).getByRole("button", { name: "Set as project defaults", exact: true }).click();
    await expect(card(page).getByRole("status")).toHaveText("Saved as project defaults");
    expect(core.readConfig(cwd).roles.reviewer).toEqual({ provider: "anthropic", model: "opus-e2e", thinkingLevel: "high" });
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("a draft is renamed inline on the card (Enter saves, Esc cancels) and in the task tab, without a browser dialog", async ({ page }, info) => {
  let draft: DraftRecord | null = null;
  page.on("dialog", (dialog) => { throw new Error(`unexpected browser dialog: ${dialog.message()}`); });
  const { cwd, select } = await setup(page, { seed: (dir) => { draft = seedDraft(dir, { until: "reviewing", title: "消息恢复改造" }); } });
  try {
    await select(MAIN);
    await expect(card(page)).toBeVisible({ timeout: 12_000 });
    await openCardBody(page, info);
    await card(page).getByRole("button", { name: "Rename task" }).click();
    const field = card(page).getByRole("textbox", { name: "Task name" });
    await field.fill("别的名字");
    await field.press("Escape");
    await expect(field).toHaveCount(0);
    expect(core.loadDraft(cwd, draft!.id).title).toBe("消息恢复改造");

    await card(page).getByRole("button", { name: "Rename task" }).click();
    await field.fill("需求对齐");
    await field.press("Enter");
    await expect(card(page).getByRole("alert")).toContainText("placeholder");
    await field.fill("SSH 临时凭据网关");
    await field.press("Enter");
    await expect(card(page).getByRole("strong").filter({ hasText: "SSH 临时凭据网关" }).or(card(page).getByText("SSH 临时凭据网关", { exact: true }))).toBeVisible();
    await expect.poll(() => core.loadDraft(cwd, draft!.id).title).toBe("SSH 临时凭据网关");
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("the card's Spec table can be collapsed and reopened", async ({ page }, info) => {
  const { cwd, select } = await setup(page, { seed: (dir) => { seedDraft(dir, { until: "reviewing" }); } });
  try {
    await select(MAIN);
    await expect(card(page)).toBeVisible({ timeout: 12_000 });
    await openCardBody(page, info);
    const table = card(page).getByRole("table");
    await expect(table).toBeVisible();
    await card(page).getByText(/^Spec \(\d+\)$/).click();
    await expect(table).toBeHidden();
    await card(page).getByText(/^Spec \(\d+\)$/).click();
    await expect(table).toBeVisible();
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
    await card(page).getByRole("button", { name: "Task history · Documents", exact: true }).click();
    const view = sideTab(page);
    const tasks = taskList(view);
    await expect(tasks.getByRole("button", { name: /新版存储迁移/ })).toContainText("Pending · Implementation · Spec 0/3", { timeout: 3_000 }); // first read on open, not the 5 s poll (2 specs + the docs spec)
    await expect(tasks.getByRole("button", { name: /旧版手机恢复/ })).toContainText("In development · 1/2 passed · Legacy task");

    await tasks.getByRole("button", { name: /旧版手机恢复/ }).click();
    await expect(view.getByText("Legacy task (single checklist).")).toBeVisible();
    const documents = view.getByRole("region", { name: "Development documents" });
    await expect(documents.getByRole("tab")).toHaveText(["Requirements and acceptance", "Research and plan", "Progress and verification", "Summary"]);
    await expect(documents.getByRole("tabpanel")).toContainText("恢复前台后补齐消息。");
    await documents.getByRole("tab", { name: "Progress and verification" }).click();
    await documents.getByRole("button", { name: "Edit document", exact: true }).click();
    await documents.getByRole("textbox", { name: "Progress and verification body" }).fill("# 验证\n\n最终回复已补齐。");
    await documents.getByRole("button", { name: "Save document", exact: true }).click();
    await expect(documents.getByText("最终回复已补齐。", { exact: true })).toBeVisible();
    expect(await readFile(join(cwd, "dev-tasks", "2026-05-01-legacy-recovery", "progress.md"), "utf8")).toBe("# 验证\n\n最终回复已补齐。");

    await view.getByRole("button", { name: "Back to tasks" }).click();
    await tasks.getByRole("button", { name: /新版存储迁移/ }).click();
    await expect(view.getByRole("region", { name: "Spec 存储迁移" })).toContainText("Door set by AI");
    await documents.getByRole("tab", { name: "Plan review" }).click();
    await expect(documents.getByRole("tabpanel")).toContainText("方案评审记录");
    await expect(documents.getByRole("tabpanel")).toContainText(`dev-tasks/${task!.id}/plan-review.md`);
    await expect(view.getByRole("button", { name: "Continue in Pi", exact: true })).toBeVisible();
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("discarding a task's unsaved document asks once, and nothing stays unsaved", async ({ page }, info) => {
  test.skip(isMobile(info), "Uses the right panel's toolbar");
  const { cwd, select } = await setup(page, { sidePanel: true, seed: (dir) => seedLegacyTask(join(dir, "dev-tasks"), "2026-05-01-legacy-recovery") });
  try {
    await select(MAIN);
    const view = sideTab(page);
    await taskList(view).getByRole("button", { name: /旧版手机恢复/ }).click();
    const documents = view.getByRole("region", { name: "Development documents" });
    await documents.getByRole("button", { name: "Edit document", exact: true }).click();
    await documents.getByRole("textbox", { name: "Requirements and acceptance body" }).fill("# 没有保存的修改");
    const asked: string[] = [];
    page.on("dialog", (dialog) => { asked.push(dialog.message()); void dialog.accept(); });
    await page.getByRole("button", { name: "Open workspace tool" }).click();
    await page.getByRole("menuitem", { name: "Tasks", exact: true }).click();
    await expect(taskList(view)).toBeVisible();
    expect(asked).toEqual(["Discard unsaved changes to Tasks?"]);
    await page.getByRole("button", { name: "Open Git Review" }).click();
    await expect(page.getByRole("tab", { name: "Git Review" })).toHaveAttribute("aria-selected", "true");
    expect(asked).toHaveLength(1);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("a project with only an app-managed legacy dev-notes shows its old task after migration", async ({ page }) => {
  const { cwd, select } = await setup(page, { sidePanel: true, seed: (dir) => seedLegacyTask(join(dir, "dev-notes"), "2026-05-01-legacy-recovery") });
  try {
    await select(MAIN);
    const view = sideTab(page);
    await expect(taskList(view).getByRole("button", { name: /旧版手机恢复/ })).toContainText("Legacy task", { timeout: 12_000 });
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
    await view.getByRole("button", { name: "Plan in chat", exact: true }).click();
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
    const row = taskList(view).getByRole("button", { name: /旧版手机恢复/ });
    await expect(row).toContainText("Legacy task · Read only", { timeout: 12_000 });
    await expect(view.getByText(/dev-notes/).first()).toBeVisible();
    await row.click();
    await expect(view.getByRole("note")).toContainText("read-only");
    await expect(view.getByRole("combobox", { name: "Task status" })).toBeDisabled();
    for (const box of await view.getByRole("checkbox").all()) await expect(box).toBeDisabled();
    const documents = view.getByRole("region", { name: "Development documents" });
    await expect(documents.getByRole("tabpanel")).toContainText("恢复前台后补齐消息。");
    await expect(documents.getByRole("button", { name: "Edit document", exact: true })).toHaveCount(0);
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
    await taskList(view).getByRole("button", { name: /待验收任务/ }).click({ timeout: 12_000 });
    await expect(view.getByRole("heading", { name: "待验收任务", level: 2 })).toBeVisible();
    await expect(view.getByText("Awaiting acceptance", { exact: true })).toBeVisible();
    const complete = view.getByRole("button", { name: "Confirm completion", exact: true });
    await expect(complete).toBeVisible();
    await complete.click();
    await expect.poll(() => (core.show(cwd, task!.id) as TaskV2Record).status).toBe("completed");
    const done = core.show(cwd, task!.id) as TaskV2Record;
    expect(done.stage).toBe("done");
    expect(done.decisions.at(-1)).toMatchObject({ kind: "confirm", by: "user" });
    // The task badge (each spec card also shows its own 已完成 status).
    await expect(view.getByText("Completed", { exact: true }).and(view.locator("span"))).toBeVisible();
    await expect(complete).toHaveCount(0);
    await expect(view.getByRole("button", { name: "Continue in Pi", exact: true })).toHaveCount(0);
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
    const summary = card(page).getByRole("button", { name: /手机任务卡片 · Implementation/ });
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    await expect(card(page).getByRole("button", { name: "Task history · Documents" })).toBeHidden();
    await expect(composer(page)).toBeInViewport();
    await summary.click();
    await expect(summary).toHaveAttribute("aria-expanded", "true");
    await expect(composer(page)).toBeInViewport();
    const bounds = await card(page).boundingBox();
    expect(bounds!.height).toBeLessThanOrEqual(page.viewportSize()!.height * 0.45);
    await page.screenshot({ path: info.outputPath("mobile-task-card.png") });

    // History opens the dev-tasks tab in the right panel overlay.
    await card(page).getByRole("button", { name: "Task history · Documents", exact: true }).click();
    const view = sideTab(page);
    await expect(view).toBeInViewport();
    await expect(taskList(view)).toContainText("手机任务卡片");
    await expect(page.getByRole("tab", { name: /^Tasks$/ }).filter({ visible: true })).toHaveAttribute("aria-selected", "true");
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
    await card(page).getByRole("button", { name: "Review and confirm", exact: true }).click();
    const view = sideTab(page);
    const blockers = view.getByRole("list", { name: "Unmet requirements" });
    // Two one-way specs need approval; the two disputes carry their recommended rulings and block nothing.
    await expect(blockers.getByRole("listitem")).toHaveCount(2);
    const confirm = view.getByRole("button", { name: "Confirm plan", exact: true });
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

// ---- Phase 2: the spec pipeline in the card and the tab ----

test("card shows review axes, worktree and approval item", async ({ page }, info) => {
  let worktree: Worktree | null = null;
  const { cwd, select, agentPosts, launches } = await setup(page, { seed: (dir) => { worktree = seedAwaitingApproval(dir).worktree; } });
  try {
    await select(MAIN);
    await expect(card(page)).toBeVisible({ timeout: 12_000 });
    await openCardBody(page, info);
    const row = card(page).getByRole("row").filter({ hasText: "存储迁移" });
    await expect(row).toContainText("Spec✓ Standards✓");
    await expect(row).toContainText("Awaiting review");
    await expect(row).toContainText(worktree!.path.split("/").at(-1)!);
    await expect(card(page).getByRole("row").filter({ hasText: "面板调整" })).toContainText("Pending");
    const item = card(page).getByRole("status").filter({ hasText: "Needs attention · 1. 存储迁移 needs one-way approval" });
    await expect(item.getByRole("button", { name: "Review and approve", exact: true })).toBeVisible();
    if (isMobile(info)) await expect(card(page).getByRole("button", { expanded: true })).toContainText("Needs attention 1");
    expect(agentPosts.filter((post) => post.type === "prompt")).toEqual([]);
    expect(launches).toEqual([]);
  } finally { await removeProject(cwd); }
});

test("approving a one-way spec from the tab records the decision", async ({ page }, info) => {
  let task: TaskV2Record | null = null;
  const { cwd, select, agentPosts } = await setup(page, { seed: (dir) => { task = seedAwaitingApproval(dir).task; } });
  try {
    await select(MAIN);
    await composer(page).fill("我的草稿");
    await openCardBody(page, info);
    await card(page).getByRole("button", { name: "Review and approve", exact: true }).click();
    const view = sideTab(page);
    const specCard = view.getByRole("region", { name: "Spec 存储迁移" });
    await expect(specCard).toContainText("Review Spec✓ Standards✓");
    const approval = specCard.getByRole("group", { name: "存储迁移 One-way approval" });
    await approval.getByRole("button", { name: "Approve", exact: true }).click();

    await expect.poll(() => (core.show(cwd, task!.id) as TaskV2Record).specs[0].status).toBe("ready_to_merge");
    const saved = core.show(cwd, task!.id) as TaskV2Record;
    expect(saved.decisions.at(-1)).toMatchObject({ kind: "approve", specId: "storage", by: "user" });
    await expect(approval).toHaveCount(0);
    const approved = specCard.getByRole("status").filter({ hasText: "Approved. The main chat will merge this Spec." });
    await approved.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(composer(page)).toHaveValue(/子 Spec storage「存储迁移」，当前状态：Ready to merge/);
    await expect(composer(page)).toHaveValue(/我的草稿/);
    expect(agentPosts.filter((post) => post.type === "prompt")).toEqual([]);
  } finally { await removeProject(cwd); }
});

test("blocked spec shows its baseline log", async ({ page }, info) => {
  let task: TaskV2Record | null = null;
  const { cwd, select } = await setup(page, { seed: async (dir) => {
    // As dev_task_spec_prepare does: the baseline fails in the new worktree, which is removed again.
    const started = advance(dir, seedPipelineTask(dir), "storage", [["prepare_started"]]);
    const worktree = createWorktree(dir, started, "storage");
    const run = await runner.runCheck({ cwd: worktree.path, command: CHECKS.baseline[0], kind: "baseline", taskId: started.id, specId: "storage", logDir: join(dir, "dev-tasks", started.id, "specs", "storage", "checks"), timeoutSeconds: 60 });
    expect(run.exit).toBe(3);
    core.recordCheck(dir, started.id, "storage", { kind: "baseline", file: "specs/storage/checks/001-baseline.log", exit: run.exit });
    gitops.removeSpecWorktree({ repoRoot: dir, path: worktree.path, branch: worktree.branch, force: true });
    const current = core.show(dir, started.id) as TaskV2Record;
    task = advance(dir, current, "storage", [["prepare_failed", { reason: `准备失败：baseline 检查退出码 3；日志：${run.logFile}` }]]);
  } });
  try {
    expect(task!.specs[0].status).toBe("blocked");
    await select(MAIN);
    await expect(card(page)).toBeVisible({ timeout: 12_000 });
    await openCardBody(page, info);
    const item = card(page).getByRole("status").filter({ hasText: "Needs attention · 1. 存储迁移 · Blocked · Preparation failed. baseline exited with code 3" });
    await expect(item.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
    await item.getByRole("button", { name: "Resolve", exact: true }).click();
    const specCard = sideTab(page).getByRole("region", { name: "Spec 存储迁移" });
    await expect(specCard).toContainText("Blocked");
    // Focusing the spec opens its pipeline details; the log itself loads only on click.
    await expect(specCard.getByText("baseline · Exit code 3")).toBeVisible();
    await specCard.getByRole("button", { name: "001-baseline.log", exact: true }).click();
    const log = specCard.locator('[aria-label="001-baseline.log"]');
    await expect(log).toContainText("baseline: 3 tests failing on main");
    await log.getByRole("button", { name: "Close", exact: true }).click();
    await expect(log).toHaveCount(0);
  } finally { await removeProject(cwd); }
});

test("three review outputs without a verdict block the spec; Retry review runs the review again on the same tests", async ({ page }, info) => {
  let task: TaskV2Record | null = null;
  const { cwd, select } = await setup(page, { seed: (dir) => {
    let current = advance(dir, seedPipelineTask(dir), "storage", [["prepare_started"]]);
    const worktree = createWorktree(dir, current, "storage");
    current = advance(dir, current, "storage", [
      ["prepared", { worktree }],
      ["dispatched", { role: "implementer", phase: "tests", jobId: "tests-1" }], ended("tests-1"),
      ["red_verified", { redSha: worktree.baseSha, redExit: 1, redLog: "specs/storage/checks/001-test.log" }],
    ]);
    // Three test reviews that finished with a report but no verdict: the third blocks the spec for the person.
    for (const jobId of ["test-review-1", "test-review-2", "test-review-3"]) {
      current = advance(dir, current, "storage", [["dispatched", { role: "codeReviewer", phase: "test_review", jobId }], ended(jobId), ["review_unusable", { jobId }]]);
    }
    task = current;
  } });
  try {
    await select(MAIN);
    await openCardBody(page, info);
    await card(page).getByRole("button", { name: "Resolve", exact: true }).first().click();
    const group = sideTab(page).getByRole("group", { name: "存储迁移 Review blocked" });
    await expect(group).toContainText("Retry review to keep tests and code unchanged");
    await group.getByRole("button", { name: "Retry review", exact: true }).click();
    await expect.poll(() => (core.show(cwd, task!.id) as TaskV2Record).specs[0].status).toBe("test_review");
    const after = (core.show(cwd, task!.id) as TaskV2Record).specs[0];
    expect(after.blockedBy).toBeUndefined();
    expect(after.testGate?.redSha).toBeTruthy();
    await expect(sideTab(page).getByRole("group", { name: "存储迁移 Review blocked" })).toHaveCount(0);
  } finally { await removeProject(cwd); }
});

test("the tab shows the green and reviewed commits and loads review issues from their file on click", async ({ page }, info) => {
  let worktree: Worktree | null = null;
  const { cwd, select } = await setup(page, { seed: (dir) => {
    const seeded = seedImplementing(dir);
    worktree = seeded.worktree;
    advance(dir, seeded.task, "storage", [
      ended("implement-1"),
      ["green_verified", { greenSha: seeded.worktree.baseSha, greenLog: "specs/storage/checks/002-green.log", exit: 0 }],
      ["dispatched", { role: "codeReviewer", phase: "code_review", jobId: "review-1", headSha: seeded.worktree.baseSha }], ended("review-1"),
      ["code_review_recorded", { jobId: "review-1", specAxis: "pass", standardsAxis: "pass", issues: [{ id: "m1", severity: "minor", text: "迁移脚本的日志可以更具体" }] }],
    ]);
  } });
  try {
    await select(MAIN);
    await openCardBody(page, info);
    await card(page).getByRole("button", { name: "Review and approve", exact: true }).click();
    const specCard = sideTab(page).getByRole("region", { name: "Spec 存储迁移" });
    const sha = worktree!.baseSha.slice(0, 10);
    await expect(specCard).toContainText(`Green commit ${sha}`);
    await expect(specCard).toContainText(`Round 1 · Spec✓ Standards✓ · Reviewed commit ${sha}`);
    await expect(specCard).toContainText("1 issues (Minor 1)");
    // Only counts are in task.json; the issue text is read from reviews/round-1.json on request.
    await expect(specCard).not.toContainText("迁移脚本的日志可以更具体");
    const read = page.waitForResponse((response) => response.url().includes("review=1"));
    await specCard.getByRole("button", { name: "View issues", exact: true }).click();
    expect((await read).status()).toBe(200);
    await expect(specCard).toContainText("迁移脚本的日志可以更具体");
  } finally { await removeProject(cwd); }
});

test("interrupted spec offers Resume which inserts a prompt into the main chat", async ({ page }, info) => {
  let task: TaskV2Record | null = null;
  const { cwd, select, agentPosts, launches } = await setup(page, { seed: (dir) => { task = seedImplementing(dir).task; } });
  try {
    expect(task!.specs[0].jobs?.at(-1)).toMatchObject({ jobId: "implement-1", status: "running" });
    await select(MAIN);
    // No runtime knows implement-1 (the main chat has none), so the list read marks the spec interrupted.
    await expect(card(page)).toBeVisible({ timeout: 12_000 });
    await openCardBody(page, info);
    const item = card(page).getByRole("status").filter({ hasText: "Needs attention · 1. 存储迁移 · Interrupted" });
    await expect(item).toBeVisible({ timeout: 12_000 });
    const saved = (core.show(cwd, task!.id) as TaskV2Record).specs[0];
    expect([saved.status, saved.interruptedFrom, saved.jobs?.at(-1)?.status]).toEqual(["interrupted", "implementing", "interrupted"]);
    expect(saved.worktree).not.toBeNull();

    await item.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(composer(page)).toHaveValue(new RegExp(`dev-tasks/${task!.id}）的子 Spec storage「存储迁移」，当前状态：Interrupted`));
    await expect(composer(page)).toHaveValue(/dev_task_status/);
    await expect(card(page).getByRole("status").filter({ hasText: "The continuation prompt is ready for you to send." })).toBeVisible();
    expect(agentPosts.filter((post) => post.type === "prompt")).toEqual([]);
    expect(launches).toEqual([]);

    // The tab names where it stopped in words, not the raw status id.
    await item.getByRole("button", { name: "Resolve", exact: true }).click();
    const specCard = sideTab(page).getByRole("region", { name: "Spec 存储迁移" });
    await expect(specCard).toContainText("Interrupted at Implementing");
    await expect(specCard.getByText(/Interrupted at/)).not.toContainText("implementing");
  } finally { await removeProject(cwd); }
});

// ---- Phase 3: task controls (pause/resume, budget, cancel, revert, revision, auto-advance) ----
// Playwright runs the server with PI_WEB_DEV_TASKS_WAKES_DISABLED=1: no card action wakes a chat.

const controlsOf = (page: Page) => card(page).getByRole("group", { name: "Task controls", exact: true });
const prompts = (posts: Record<string, unknown>[]) => posts.filter((post) => post.type === "prompt" || post.type === "follow_up");
/** storage merged into `main` of the temp repository as dev_task_spec_merge would land it (a real commit with the trailer). */
function seedMerged(cwd: string): { task: TaskV2Record; sha: string } {
  const seeded = seedAwaitingApproval(cwd);
  let task = core.approveSpec(cwd, seeded.task.id, seeded.task.version, "storage") as TaskV2Record;
  // The merge gate sees the reviewed commit on a clean `main`, as the merge tool reports it.
  task = advance(cwd, task, "storage", [["merge_started", { targetClean: true, currentBranch: "main", headSha: seeded.worktree.baseSha }]]);
  writeFileSync(join(cwd, "storage.txt"), "迁移后的存储\n");
  git(cwd, "add", "storage.txt");
  git(cwd, "commit", "-q", "-m", `feat: 存储迁移\n\nDev-Task: ${task.id}/storage`);
  const sha = git(cwd, "rev-parse", "HEAD").trim();
  task = advance(cwd, task, "storage", [["merged", { commitSha: sha, hiddenRef: `refs/dev-tasks/${task.id}/storage` }]]);
  return { task, sha };
}

test("pause and resume from the card", async ({ page }, info) => {
  let task: TaskV2Record | null = null;
  const { cwd, select, agentPosts } = await setup(page, { seed: (dir) => { task = seedTask(dir, "可暂停任务"); } });
  try {
    await select(MAIN);
    await openCardBody(page, info);
    const controls = controlsOf(page);
    await controls.getByRole("button", { name: "Pause", exact: true }).click();
    await expect.poll(() => (core.show(cwd, task!.id) as TaskV2Record).paused?.reason).toBe("user");
    await expect(card(page)).toContainText("Paused");
    const resume = controls.getByRole("button", { name: "Resume", exact: true });
    await expect(resume).toBeEnabled();
    await expect(controls.getByRole("button", { name: "Pause", exact: true })).toHaveCount(0);
    await resume.click();
    await expect.poll(() => (core.show(cwd, task!.id) as TaskV2Record).paused ?? null).toBeNull();
    await expect(controls.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
    await expect(card(page)).not.toContainText("Paused");
    const saved = core.show(cwd, task!.id) as TaskV2Record;
    expect(saved.decisions.slice(-2).map((item) => [item.kind, item.by])).toEqual([["pause", "user"], ["resume", "user"]]);
    expect(prompts(agentPosts)).toEqual([]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("a budget-paused task shows 预算已用完 and 加预算 clears it", async ({ page }, info) => {
  let task: TaskV2Record | null = null;
  const { cwd, select, agentPosts } = await setup(page, { seed: (dir) => {
    const seeded = seedTask(dir, "预算任务");
    const limited = core.setBudget(dir, seeded.id, seeded.version, { maxCalls: 2, maxCost: null }) as TaskV2Record;
    task = core.addUsage(dir, limited.id, { role: "main", calls: 2 }) as TaskV2Record;
  } });
  try {
    expect(task!.paused?.reason).toBe("budget");
    await select(MAIN);
    await openCardBody(page, info);
    await expect(card(page)).toContainText("Budget exhausted");
    const item = card(page).getByRole("status").filter({ hasText: "Needs attention · Budget exhausted · Model calls 2/2" });
    await expect(item).toBeVisible();
    // 继续 does not lift a budget pause; only more budget does.
    await expect(controlsOf(page).getByRole("button", { name: "Resume", exact: true })).toBeDisabled();
    const add = item.getByRole("button", { name: "Increase budget", exact: true });
    await expect(add).toBeDisabled();
    await item.getByRole("spinbutton", { name: "Additional calls" }).fill("5");
    await add.click();
    await expect.poll(() => (core.show(cwd, task!.id) as TaskV2Record).budget).toEqual({ maxCalls: 7, maxCost: null });
    const saved = core.show(cwd, task!.id) as TaskV2Record;
    expect(saved.paused ?? null).toBeNull();
    expect(saved.decisions.at(-1)).toMatchObject({ kind: "budget", by: "user" });
    await expect(card(page)).not.toContainText("Budget exhausted");
    await expect(card(page)).toContainText("Used 2 calls / limit 7");
    expect(prompts(agentPosts)).toEqual([]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("cancel asks twice, shows its result in the tab and the task leaves the card", async ({ page }, info) => {
  let task: TaskV2Record | null = null;
  const { cwd, select } = await setup(page, { seed: (dir) => { task = seedTask(dir, "要取消的任务"); } });
  try {
    await select(MAIN);
    await openCardBody(page, info);
    await controlsOf(page).getByRole("button", { name: "Cancel", exact: true }).click();
    const confirm = page.locator(`[data-testid="dev-task-card-confirm-cancel"][data-task-id="${task!.id}"]`);
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText("cannot resume");
    // The first click only asks.
    expect((core.show(cwd, task!.id) as TaskV2Record).status).toBe("planned");
    await confirm.getByRole("button", { name: "Keep task", exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await controlsOf(page).getByRole("button", { name: "Cancel", exact: true }).click();
    await confirm.getByRole("button", { name: "Confirm cancellation", exact: true }).click();
    await expect.poll(() => (core.show(cwd, task!.id) as TaskV2Record).status).toBe("cancelled");
    expect((core.show(cwd, task!.id) as TaskV2Record).decisions.at(-1)).toMatchObject({ kind: "cancel", by: "user" });

    const controls = sideTab(page).getByRole("region", { name: "Task controls", exact: true });
    await expect(controls).toContainText("Task cancelled.");
    await expect(controls).toContainText("Cancelled and read-only. The worktree  and branch will be kept.");
    await expect(controls.getByRole("button", { name: "Cancel task", exact: true })).toBeDisabled();
    await expect(card(page)).toHaveCount(0);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("Revert task from the ⋯ menu asks twice and reverts the real merge commit", async ({ page }, info) => {
  let seeded: { task: TaskV2Record; sha: string } | null = null;
  const { cwd, select, agentPosts } = await setup(page, { seed: (dir) => { seeded = seedMerged(dir); } });
  try {
    const { task, sha } = seeded!;
    expect(task.specs[0].status).toBe("merged");
    await select(MAIN);
    await openCardBody(page, info);
    await expect(card(page).getByRole("row").filter({ hasText: "存储迁移" })).toContainText("Merged");
    await controlsOf(page).getByRole("button", { name: "More task actions" }).click();
    await card(page).getByRole("menuitem", { name: "Revert task" }).click();
    const confirm = page.locator(`[data-testid="dev-task-card-confirm-revert"][data-task-id="${task.id}"]`);
    await expect(confirm).toContainText("cannot be undone");
    await expect(confirm).toContainText("storage");
    expect(git(cwd, "rev-parse", "HEAD").trim()).toBe(sha);
    await confirm.getByRole("button", { name: "Confirm revert", exact: true }).click();

    await expect.poll(() => (core.show(cwd, task.id) as TaskV2Record).status).toBe("reverted");
    const saved = core.show(cwd, task.id) as TaskV2Record;
    const revertSha = saved.revert!.commits[0].revertSha!;
    expect(git(cwd, "rev-parse", "HEAD").trim()).toBe(revertSha);
    expect(git(cwd, "log", "-1", "--format=%B")).toContain(`This reverts commit ${sha}.`);
    expect(existsSync(join(cwd, "storage.txt"))).toBe(false);
    expect(git(cwd, "status", "--porcelain").trim()).toBe("");

    // Fully reverted, the task leaves the card and its result opens in the tab.
    await expect(card(page)).toHaveCount(0);
    const view = sideTab(page);
    await expect(view.getByText("Reverted", { exact: true }).and(view.locator("span"))).toBeVisible();
    const controls = view.getByRole("region", { name: "Task controls", exact: true });
    await expect(controls).toContainText(`Reverted storage (${sha.slice(0, 10)}). Nothing was pushed.`);
    await expect(controls.getByRole("list", { name: "Revert history" })).toContainText(`Reverted (${revertSha.slice(0, 10)})`);
    await expect(controls).toContainText("Task reverted and read-only.");
    expect(prompts(agentPosts)).toEqual([]);
  } finally { await removeProject(cwd); }
});

test("Revise requirements creates a revision draft; the card shows Revising and opens the draft's confirmation", async ({ page }, info) => {
  let task: TaskV2Record | null = null;
  const { cwd, select, agentPosts } = await setup(page, { seed: (dir) => { task = seedTask(dir, "要修订的任务"); } });
  try {
    await select(MAIN);
    await openCardBody(page, info);
    await controlsOf(page).getByRole("button", { name: "More task actions" }).click();
    await card(page).getByRole("menuitem", { name: "Revise requirements" }).click();
    await expect.poll(() => (core.show(cwd, task!.id) as TaskV2Record).paused?.reason).toBe("revision");
    const paused = (core.show(cwd, task!.id) as TaskV2Record).paused as { draftId?: string };
    const draft = core.loadDraft(cwd, paused.draftId!) as DraftRecord & { revisionOf?: string };
    expect(draft.revisionOf).toBe(task!.id);
    expect(draft.mainSession).toEqual({ engine: "pi", id: MAIN });
    // The tab opens the new draft (phones close the panel again to show the composer); the revision
    // prompt waits in the composer, never sent.
    const view = sideTab(page);
    if (!isMobile(info)) await expect(view.getByRole("heading", { name: "Revision · 要修订的任务", level: 2 })).toBeVisible();
    await expect(composer(page)).toHaveValue(new RegExp(`已创建修订草稿 ${draft.id}`));
    expect(prompts(agentPosts)).toEqual([]);

    await openCardBody(page, info);
    await expect(card(page)).toContainText("Revising");
    await expect(card(page).getByRole("status").filter({ hasText: "Task paused until you confirm or discard the revision." })).toBeVisible();
    await expect(controlsOf(page).getByRole("button", { name: "Resume", exact: true })).toBeDisabled();

    // The main agent runs plan and review on the draft (seeded through the core); then it waits for the user.
    let current = core.setDraftState(cwd, draft.id, draft.version, "planning");
    writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify(PLAN));
    current = core.setDraftState(cwd, current.id, current.version, "reviewing");
    current = core.recordReview(cwd, current.id, current.version, { round: 1, verdicts: [], replies: [], issues: [] });
    expect(core.planReady(cwd, current.id, current.version).errors).toEqual([]);
    const item = card(page).getByRole("status").filter({ hasText: "Confirm or discard the revision" });
    await expect(item).toBeVisible({ timeout: 12_000 });
    await item.getByRole("button", { name: "Open revision", exact: true }).click();
    await expect(view.getByRole("heading", { name: "Revision · 要修订的任务", level: 2 })).toBeVisible();
    await expect(view.getByRole("region", { name: "Requirements revision" })).toContainText("要修订的任务");
    await expect(view.getByRole("button", { name: "Confirm revision", exact: true })).toBeVisible();
    await expect(view.getByRole("button", { name: "Discard revision", exact: true })).toBeVisible();
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("the auto-advance switch toggles and persists", async ({ page }, info) => {
  let task: TaskV2Record | null = null;
  const { cwd, select } = await setup(page, { seed: (dir) => { task = seedTask(dir, "自动推进任务"); } });
  try {
    expect(task!.autoAdvance).toBe(true);
    await select(MAIN);
    await openCardBody(page, info);
    const toggle = controlsOf(page).getByRole("switch", { name: "Auto-advance" });
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect.poll(() => (core.show(cwd, task!.id) as TaskV2Record).autoAdvance).toBe(false);
    await expect(toggle).not.toBeChecked();
    expect((core.show(cwd, task!.id) as TaskV2Record).decisions.at(-1)).toMatchObject({ kind: "advance", detail: "关闭自动推进", by: "user" });

    await select(MAIN);
    await openCardBody(page, info);
    await expect(controlsOf(page).getByRole("switch", { name: "Auto-advance" })).not.toBeChecked();
    await controlsOf(page).getByRole("switch", { name: "Auto-advance" }).click();
    await expect.poll(() => (core.show(cwd, task!.id) as TaskV2Record).autoAdvance).toBe(true);
    await expect(controlsOf(page).getByRole("switch", { name: "Auto-advance" })).toBeChecked();
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("at 320px the card controls wrap and the ⋯ menu and confirmations stay reachable", async ({ page }, info) => {
  test.skip(!isMobile(info), "mobile layout only");
  await page.setViewportSize({ width: 320, height: 640 });
  let task: TaskV2Record | null = null;
  const { cwd, select } = await setup(page, { seed: (dir) => { task = seedMerged(dir).task; } });
  try {
    await select(MAIN);
    await openCardBody(page, info);
    const within = async (locator: ReturnType<Page["locator"]>) => {
      await locator.scrollIntoViewIfNeeded();
      await expect(locator).toBeInViewport();
      const box = (await locator.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(320);
    };
    const controls = controlsOf(page);
    for (const name of ["Pause", "Cancel", "More task actions"]) await within(controls.getByRole("button", { name, exact: true }));
    await within(controls.getByRole("switch", { name: "Auto-advance" }));
    expect(await card(page).evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

    await controls.getByRole("button", { name: "More task actions" }).click();
    const menu = card(page).getByRole("menu");
    await expect(menu).toBeVisible();
    // Not clipped by the card's scroll area: the topmost element at each item's centre is the item.
    for (const name of ["Revise requirements", "Revert task"]) {
      const entry = menu.getByRole("menuitem", { name });
      await within(entry);
      expect(await entry.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      })).toBe(true);
    }
    await page.screenshot({ path: info.outputPath("task-controls-menu-320.png") });
    await menu.getByRole("menuitem", { name: "Revert task" }).click();
    const revert = page.locator(`[data-testid="dev-task-card-confirm-revert"][data-task-id="${task!.id}"]`);
    for (const name of ["Confirm revert", "Keep changes"]) await within(revert.getByRole("button", { name, exact: true }));
    await revert.getByRole("button", { name: "Keep changes", exact: true }).click();

    await controls.getByRole("button", { name: "Cancel", exact: true }).click();
    const cancel = page.locator(`[data-testid="dev-task-card-confirm-cancel"][data-task-id="${task!.id}"]`);
    for (const name of ["Confirm cancellation", "Keep task"]) await within(cancel.getByRole("button", { name, exact: true }));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await page.screenshot({ path: info.outputPath("task-controls-confirm-320.png") });
    await cancel.getByRole("button", { name: "Keep task", exact: true }).click();
    expect((core.show(cwd, task!.id) as TaskV2Record).status).not.toBe("cancelled");
  } finally { await removeProject(cwd); }
});

// ---- Phase 4: docs spec, final review, acceptance, rulings and summary ----

const head = (cwd: string) => git(cwd, "rev-parse", "HEAD").trim();
const cardComplete = (page: Page, id: string) => card(page).locator(`[data-testid="dev-task-card-complete"][data-task-id="${id}"]`);
const finalRow = (page: Page, id: string) => card(page).locator(`[data-testid="dev-task-card-final-review"][data-task-id="${id}"]`);
const rulingsOf = (page: Page, id: string) => card(page).locator(`[data-testid="dev-task-card-rulings"][data-task-id="${id}"]`);
type RawSpec = TaskV2Record["specs"][number];
/**
 * Every spec (the docs spec included) merged into `main` of the temp repository, one real commit
 * each, and the task waiting in review: the state the pipeline leaves before the final review.
 */
function seedAllMerged(cwd: string): TaskV2Record {
  const task = seedPipelineTask(cwd);
  return mergeSpecs(cwd, task.id, task.specs.map((item) => item.id));
}
/**
 * Lands `specIds` on `main` (a real commit each) and records them merged through the real `merged`
 * transition (from `merging`), which ticks their steps and acceptance: nothing is ticked by hand. Once
 * every spec is merged the task waits in review.
 */
function mergeSpecs(cwd: string, id: string, specIds: string[]): TaskV2Record {
  const base = head(cwd);
  const commits = new Map(specIds.map((specId) => {
    writeFileSync(join(cwd, `${specId}.txt`), `${specId}\n`);
    git(cwd, "add", `${specId}.txt`);
    git(cwd, "commit", "-q", "-m", `feat: ${specId}\n\nDev-Task: ${id}/${specId}`);
    return [specId, head(cwd)] as const;
  }));
  const file = join(cwd, "dev-tasks", id, "task.json");
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> & { specs: RawSpec[] };
  // The pipeline state right before the merge lands (a squash in progress), unticked.
  raw.specs = raw.specs.map((item) => !commits.has(item.id) ? item : {
    ...item, status: "merging",
    worktree: { path: `${cwd}-worktrees/${item.id}`, branch: `dev-tasks/x/${item.id}`, baseSha: base },
  } as RawSpec);
  writeFileSync(file, JSON.stringify(raw, null, 2) + "\n");
  let task = core.show(cwd, id) as TaskV2Record;
  for (const specId of specIds) {
    task = core.transition(cwd, id, task.version, specId, "merged", { commitSha: commits.get(specId)!, hiddenRef: `refs/dev-tasks/${id}/${specId}` }) as TaskV2Record;
  }
  return task;
}
/** One final review round as the tools record it: dispatched on a clean `main` at its HEAD, ended, verdict from the reviewer. */
function finalRound(cwd: string, id: string, verdict: string, jobId: string, issues: unknown[] = []): TaskV2Record {
  let current = core.finalReviewDispatched(cwd, id, (core.show(cwd, id) as TaskV2Record).version, { jobId, headSha: head(cwd), targetClean: true, currentBranch: "main" });
  current = core.finalReviewJobEnded(cwd, id, current.version, { jobId, status: "completed" });
  return core.recordFinalReview(cwd, id, current.version, { jobId, verdict, issues });
}
const ISSUE = { id: "f1", severity: "important", text: "存储迁移与面板之间缺少集成测试", file: "lib/panel.ts", specId: "panel" };

test("the docs spec shows its Documents badge and depends on every code spec", async ({ page }, info) => {
  let task: TaskV2Record | null = null;
  const { cwd, select } = await setup(page, { seed: (dir) => { task = seedPipelineTask(dir); } });
  try {
    const docs = task!.specs.find((item) => item.id === "docs")!;
    expect(docs).toMatchObject({ kind: "docs", title: "Update documentation", door: "two-way", dependsOn: ["storage", "panel"] });
    await select(MAIN);
    await openCardBody(page, info);
    const row = card(page).locator('tr[data-spec-id="docs"]');
    await expect(row.locator('[data-testid="dev-task-card-spec-kind"]')).toHaveText("Docs");
    await expect(row).toContainText("Update documentation");
    await expect(row.locator("td").first()).toHaveAttribute("title", /Depends on all code specs \(storage, panel\)/);
    // Code specs carry no badge; nothing is final-reviewed before every spec is merged.
    await expect(card(page).locator('tr[data-spec-id="storage"] [data-testid="dev-task-card-spec-kind"]')).toHaveCount(0);
    await expect(finalRow(page, task!.id)).toHaveCount(0);

    await card(page).getByRole("button", { name: "Task history · Documents", exact: true }).click();
    const view = sideTab(page);
    await taskList(view).getByRole("button", { name: /消息恢复改造/ }).click();
    const section = view.getByRole("region", { name: "Spec Update documentation" });
    await expect(section.locator('[data-testid="dev-task-spec-kind"][data-spec-id="docs"]')).toHaveText("Docs");
    await expect(section).toContainText("Depends on all code specs (storage, panel)");
    await expect(section).toContainText("Documentation Spec. Only edit the listed documents (docs/product/example.md)");
    await expect(section).toContainText("No test gate");
  } finally { await removeProject(cwd); }
});

test("Confirm completion waits for a passing final review, then completes the task", async ({ page }, info) => {
  let task: TaskV2Record | null = null;
  const { cwd, select, agentPosts } = await setup(page, { seed: (dir) => { task = seedAllMerged(dir); } });
  try {
    const id = task!.id;
    expect(task!.finalReview).toEqual({ cycleStart: 1, rounds: [], job: null });
    // The merges ticked every spec (the seed ticks nothing by hand): the task waits in review (待验收).
    expect(task!.status).toBe("review");
    expect(task!.specs.every((item) => item.checklist.every((check) => check.done) && item.steps.every((step) => step.status === "completed"))).toBe(true);
    await select(MAIN);
    await openCardBody(page, info);
    await expect(finalRow(page, id)).toContainText("Pending review");
    const complete = cardComplete(page, id);
    const button = complete.getByRole("button", { name: "Confirm completion", exact: true });
    await expect(button).toBeDisabled();
    await expect(complete).toContainText("The main agent must complete final review first");

    // A fix_then_complete verdict: still not completable. (A running reviewer is not seeded here:
    // without a live main chat runtime the list read marks its job interrupted, as it should.)
    finalRound(cwd, id, "fix_then_complete", "final-1", [ISSUE]);
    await expect(finalRow(page, id)).toContainText("Failed (1 issue)", { timeout: 12_000 });
    await expect(finalRow(page, id)).toContainText("Round 1");
    await expect(button).toBeDisabled();
    await expect(complete).toContainText("Final review failed (round 1 — Fix before completion)");

    // The one fix spec of this cycle (a 修复 row), merged through the pipeline; then the second round passes.
    const fixed = core.addFixSpec(cwd, id, (core.show(cwd, id) as TaskV2Record).version, {
      title: "补集成测试", reason: "整体审查 f1：缺少集成测试", goal: "补上存储与面板的集成测试", acceptance: ["集成测试通过"], steps: ["写测试", "修复"],
      testCases: [{ id: "it1", acceptance: 0, given: "迁移后的存储", when: "打开面板", then: "列出迁移的数据", kind: "unit", file: "lib/integration.test.mjs" }],
    }) as TaskV2Record;
    expect(fixed.specs.at(-1)).toMatchObject({ id: "final-fix", kind: "fix" });
    await expect(card(page).locator('tr[data-spec-id="final-fix"] [data-testid="dev-task-card-spec-kind"]')).toHaveText("Fix", { timeout: 12_000 });
    // The fix spec opened the task again (开发中); its merge ticks it and the task is back in review.
    expect((core.show(cwd, id) as TaskV2Record).status).toBe("in_progress");
    // The card saw the task leave review: the completion row is gone while the fix spec is open.
    await expect(complete).toHaveCount(0, { timeout: 12_000 });
    const refixed = mergeSpecs(cwd, id, ["final-fix"]);
    expect(refixed.status).toBe("review");
    expect(refixed.specs.find((item) => item.id === "final-fix")!.checklist.every((check) => check.done)).toBe(true);
    // Back in review after the real merge: the row returns, still disabled until the second round passes.
    await expect(complete).toHaveCount(1, { timeout: 12_000 });
    await expect(button).toBeDisabled();
    await expect(complete).toContainText("Final review failed (round 1 — Fix before completion)");
    finalRound(cwd, id, "can_complete", "final-2");
    // "通过" is also inside "Failed": wait for the round, then check the exact label.
    await expect(finalRow(page, id)).toContainText("Round 2 (cycle attempt 2)", { timeout: 12_000 });
    await expect(finalRow(page, id)).toHaveAttribute("data-final-status", "completed");
    await expect(finalRow(page, id)).not.toContainText("Failed");
    await expect(button).toBeEnabled();
    await button.click();
    await expect.poll(() => (core.show(cwd, id) as TaskV2Record).status).toBe("completed");
    expect((core.show(cwd, id) as TaskV2Record).decisions.at(-1)).toMatchObject({ kind: "confirm", by: "user" });
    expect(prompts(agentPosts)).toEqual([]);
  } finally { await removeProject(cwd); }
});

test("a blocked final review: Accept as is takes a reason and a confirmation; a moved target needs Accept again", async ({ page }, info) => {
  let task: TaskV2Record | null = null;
  const { cwd, select, agentPosts } = await setup(page, { seed: (dir) => { task = finalRound(dir, seedAllMerged(dir).id, "cannot_complete", "final-1", [ISSUE]); } });
  try {
    const id = task!.id;
    expect(task!.status).toBe("blocked");
    expect(task!.finalReview!.blockedReason).toBe("整体审查结论：不可完成（第 1 轮）");
    await select(MAIN);
    await openCardBody(page, info);
    await expect(finalRow(page, id)).toContainText("Failed (1 issue)");
    await expect(cardComplete(page, id).getByRole("button", { name: "Confirm completion", exact: true })).toBeDisabled();
    await expect(cardComplete(page, id)).toContainText("Task blocked by final review (Cannot complete after round 1)");
    await card(page).locator(`[data-testid="dev-task-card-open-final-review"][data-task-id="${id}"]`).click();

    const view = sideTab(page);
    const section = view.locator(`[data-testid="dev-task-final-review"][data-task-id="${id}"]`);
    await expect(section).toBeVisible();
    await expect(section).toContainText("Round 1 · Cannot complete");
    const accept = section.locator('[data-testid="dev-task-accept-final-review"][data-mode="accept"]');
    await expect(accept).toContainText("Final review failed. Task blocked");
    const submit = accept.getByRole("button", { name: "Accept as is", exact: true });
    // A list refresh can re-render the section right after the click: reopen until the form shows.
    const opener = accept.getByRole("button", { name: "Accept as is…", exact: true });
    await expect(async () => { if (await opener.isVisible()) await opener.click(); await expect(submit).toBeVisible({ timeout: 1_000 }); }).toPass({ timeout: 12_000 });
    await expect(submit).toBeDisabled();
    await accept.getByRole("textbox", { name: /Reason for accepting/ }).fill("集成测试留到下一期补");
    // The reason alone is not enough: the second step is the explicit confirmation.
    await expect(submit).toBeDisabled();
    expect((core.show(cwd, id) as TaskV2Record).finalReview!.acceptedHead).toBeUndefined();
    await accept.getByRole("checkbox").check();
    await submit.click();
    await expect.poll(() => (core.show(cwd, id) as TaskV2Record).finalReview!.acceptedHead).toBe(head(cwd));
    let saved = core.show(cwd, id) as TaskV2Record;
    expect(saved.status).toBe("review");
    expect(saved.finalReview!.blockedReason).toBeUndefined();
    expect(saved.decisions.at(-1)).toMatchObject({ kind: "accept", by: "user" });
    expect(saved.decisions.at(-1)!.detail).toContain("集成测试留到下一期补");

    // The user commits on the target after accepting: completion is refused with the re-accept hint.
    git(cwd, "commit", "-q", "--allow-empty", "-m", "chore: 用户自己的提交");
    const tabComplete = view.locator(`[data-testid="dev-task-tab-complete"][data-task-id="${id}"]`).getByRole("button", { name: "Confirm completion", exact: true });
    await expect(tabComplete).toBeEnabled();
    await tabComplete.click();
    await expect(view.getByRole("alert").filter({ hasText: "The target branch changed after acceptance" })).toBeVisible();
    await expect(view.getByTestId("dev-task-complete-hint")).toContainText("Accept again");
    expect((core.show(cwd, id) as TaskV2Record).status).toBe("review");

    const reaccept = section.locator('[data-testid="dev-task-accept-final-review"][data-mode="reaccept"]');
    const resubmit = reaccept.getByRole("button", { name: "Accept again", exact: true });
    const reopener = reaccept.getByRole("button", { name: "Accept again…", exact: true });
    await expect(async () => { if (await reopener.isVisible()) await reopener.click(); await expect(resubmit).toBeVisible({ timeout: 1_000 }); }).toPass({ timeout: 12_000 });
    await expect(resubmit).toBeDisabled();
    await reaccept.getByRole("textbox", { name: /Reason for accepting/ }).fill("新提交只是我自己的整理");
    await reaccept.getByRole("checkbox").check();
    await resubmit.click();
    await expect.poll(() => (core.show(cwd, id) as TaskV2Record).finalReview!.acceptedHead).toBe(head(cwd));
    if ((core.show(cwd, id) as TaskV2Record).status !== "completed") await tabComplete.click();
    await expect.poll(() => (core.show(cwd, id) as TaskV2Record).status).toBe("completed");
    saved = core.show(cwd, id) as TaskV2Record;
    expect(saved.decisions.slice(-2).map((item) => [item.kind, item.by])).toEqual([["accept", "user"], ["confirm", "user"]]);
    expect(prompts(agentPosts)).toEqual([]);
  } finally { await removeProject(cwd); }
});

test("the card lists the main agent's rulings as plain text and whether summary.md is written", async ({ page }, info) => {
  let task: TaskV2Record | null = null;
  const { cwd, select } = await setup(page, { seed: (dir) => {
    const id = finalRound(dir, seedAllMerged(dir).id, "can_complete", "final-1").id;
    core.addRuling(dir, id, { decision: "迁移失败时保留旧表 <b>一周</b>", reason: "回退只需改读路径", cost: "多占一周存储" });
    core.addRuling(dir, id, { decision: "面板不做虚拟滚动", reason: "列表最多 200 行", cost: "超过 200 行时卡顿", specId: "panel" });
    task = core.show(dir, id) as TaskV2Record;
  } });
  try {
    const id = task!.id;
    expect(task!.rulings).toHaveLength(2);
    expect(task!.summaryWritten).toBe(false);
    await select(MAIN);
    await openCardBody(page, info);
    const rulings = rulingsOf(page, id);
    await expect(rulings.locator("summary")).toHaveText("Main agent decisions (2) · Summary missing");
    await rulings.locator("summary").click();
    const items = rulings.getByRole("listitem");
    await expect(items).toHaveCount(2);
    // Plain text: markup in a ruling is shown, never rendered.
    await expect(items.first()).toContainText("迁移失败时保留旧表 <b>一周</b>");
    await expect(rulings.locator("b", { hasText: "一周" })).toHaveCount(0);
    await expect(items.first()).toContainText("Reason — 回退只需改读路径");
    await expect(items.first()).toContainText("Trade-off — 多占一周存储");
    await expect(rulings.locator("[data-summary-written]")).toHaveAttribute("data-summary-written", "false");

    const current = core.readDocument(cwd, id, "summary");
    core.writeDocument(cwd, id, "summary", "# 总结\n\n## 最终行为\n\n消息恢复改造完成。\n\n## 裁定清单\n\n- 迁移失败时保留旧表一周\n", current.version);
    await expect(rulings.locator("summary")).toHaveText("Main agent decisions (2) · Summary written", { timeout: 12_000 });
    await expect(rulings.locator("[data-summary-written]")).toHaveAttribute("data-summary-written", "true");

    // The tab lists the same rulings next to the summary state.
    await card(page).getByRole("button", { name: "Task history · Documents", exact: true }).click();
    const view = sideTab(page);
    await taskList(view).getByRole("button", { name: /消息恢复改造/ }).click();
    const section = view.locator(`[data-testid="dev-task-rulings"][data-task-id="${id}"]`);
    await expect(section).toContainText("Main agent decisions (2)");
    await expect(section).toContainText("面板不做虚拟滚动");
    await expect(section).toContainText("Summary written");
  } finally { await removeProject(cwd); }
});

test("the final reviewer is the fifth role and suggests the strongest model", async ({ page }, info) => {
  const { cwd, select } = await setup(page, { seed: (dir) => { seedDraft(dir, { until: "reviewing" }); } });
  try {
    await select(MAIN);
    await expect(card(page)).toBeVisible({ timeout: 12_000 });
    await openCardBody(page, info);
    await card(page).getByRole("button", { name: "Models by stage" }).click();
    const chip = card(page).locator('[data-role="finalReviewer"]');
    await expect(chip).toContainText("Main chat");
    await expect(chip).toHaveAttribute("title", /Strongest model recommended\x20\(never selected automatically\)/);
    await expect(card(page).locator("[data-role]")).toHaveCount(5);
    await chip.click();
    const editor = card(page).getByRole("group", { name: "Role models" });
    await expect(editor.getByRole("combobox", { name: "Final review model" }).locator("option:checked")).toHaveText("Use main chat (Strongest model recommended)");
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("at 320px the final review rows, rulings and the acceptance form stay reachable without overflow", async ({ page }, info) => {
  test.skip(!isMobile(info), "mobile layout only");
  await page.setViewportSize({ width: 320, height: 640 });
  let task: TaskV2Record | null = null;
  const { cwd, select } = await setup(page, { seed: (dir) => {
    const id = finalRound(dir, seedAllMerged(dir).id, "cannot_complete", "final-1", [ISSUE]).id;
    core.addRuling(dir, id, { decision: "一个很长的裁定用来检查窄屏下的换行，不应撑出横向滚动条：迁移失败时保留旧表一周", reason: "回退只需改读路径", cost: "多占一周存储" });
    task = core.show(dir, id) as TaskV2Record;
  } });
  try {
    const id = task!.id;
    await select(MAIN);
    await openCardBody(page, info);
    const within = async (locator: ReturnType<Page["locator"]>) => {
      await locator.scrollIntoViewIfNeeded();
      await expect(locator).toBeInViewport();
      const box = (await locator.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(320);
    };
    await within(finalRow(page, id).getByRole("button", { name: "View final review history" }));
    await within(cardComplete(page, id).getByRole("button", { name: "Confirm completion", exact: true }));
    const rulings = rulingsOf(page, id);
    await within(rulings.locator("summary"));
    await rulings.locator("summary").click();
    await within(rulings.getByRole("listitem").first());
    const openReview = card(page).locator(`[data-testid="dev-task-card-open-final-review"][data-task-id="${id}"]`);
    await within(openReview);
    expect(await card(page).evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await page.screenshot({ path: info.outputPath("final-review-card-320.png") });

    await openReview.click();
    const view = sideTab(page);
    const accept = view.locator(`[data-testid="dev-task-accept-final-review"][data-task-id="${id}"]`);
    const opener = accept.getByRole("button", { name: "Accept as is…", exact: true });
    const submit = accept.getByRole("button", { name: "Accept as is", exact: true });
    await within(opener);
    await expect(async () => { if (await opener.isVisible()) await opener.click(); await expect(submit).toBeVisible({ timeout: 1_000 }); }).toPass({ timeout: 12_000 });
    await expect(submit).toBeDisabled();
    await within(accept.getByRole("textbox", { name: /Reason for accepting/ }));
    await within(accept.getByRole("checkbox"));
    await within(submit);
    expect(await view.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await page.screenshot({ path: info.outputPath("final-review-accept-320.png") });
    await accept.getByRole("button", { name: "Cancel", exact: true }).click();
    expect((core.show(cwd, id) as TaskV2Record).status).toBe("blocked");
  } finally { await removeProject(cwd); }
});
