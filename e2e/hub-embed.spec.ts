import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "./support/test";

const machinePort = Number(process.env.PI_WEB_E2E_PORT ?? "30142");
const hubPort = machinePort + 100;
const framePort = machinePort + 101;
const hubUrl = `http://127.0.0.1:${hubPort}/`;
const frameUrl = `http://127.0.0.1:${framePort}/`;

type Message = Record<string, unknown> & { type: string };
type HubWindow = Window & { received: Message[]; send(message: Message): void };

let hub: ChildProcess;
let root: string;

test.beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-e2e-hub-embed-")));
  for (const name of ["alpha", "beta", "gamma", "delta", "beta-worktree"]) mkdirSync(join(root, name));
  hub = fork(resolve("e2e/support/hub-parent.cjs"), [`http://127.0.0.1:${machinePort}`, String(hubPort), String(framePort)], {
    execArgv: ["--require", resolve("server/test-env.cjs")],
    env: { ...process.env, PI_WEB_SESSION_COOKIE: "pi_web_hub_session", PI_WEB_PASSWORD: "hub-password" },
  });
  await new Promise((done, failed) => { hub.once("message", done); hub.once("exit", (code) => failed(new Error(`the hub ended with ${code}`))); });
});

test.afterAll(async () => {
  const ended = new Promise((done) => hub.once("exit", done));
  hub.disconnect();
  await ended;
  rmSync(root, { recursive: true, force: true });
});

const at = (name: string) => join(root, name);
const project = (name: string, cwd = name, sessionId: string | null = null) => ({ id: at(name), projectRoot: at(name), cwd: at(cwd), label: name, sessionId, lastActive: 1 });

/** What the page would load that is not about the hub, and the projects in its rail (the first one is open).
 * Returns what must not happen: errors, and parts for outside the hub that appear in the frame even briefly. */
async function prepare(page: Page, projects = [project("alpha"), project("beta", "beta-worktree")], storage: Record<string, unknown> = {}) {
  const problems: string[] = [];
  page.on("console", (message) => { if (/same key|hydrat|shown in the hub/i.test(message.text())) problems.push(message.text()); });
  page.on("pageerror", (error) => problems.push(String(error)));
  await page.addInitScript(({ port, entries }) => {
    if (location.port !== port) return;
    if (window.parent !== window) new MutationObserver(() => {
      if (document.querySelector(".project-bottom-bar, .mobile-fullscreen-prompt")) console.log("shown in the hub");
    }).observe(document, { childList: true, subtree: true });
    for (const [key, value] of entries) if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
  }, { port: String(framePort), entries: Object.entries({
    "pi-web:project-workspaces:v1": { activeId: projects[0]?.id ?? null, workspaces: projects },
    ...storage,
  }).map(([key, value]) => [key, JSON.stringify(value)] as const) });
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [], runningSessionIds: [] } }));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/agent/running/events", (route) => route.fulfill({ contentType: "text/event-stream", body: 'data: {"type":"running","runningSessionIds":[]}\n\n' }));
  return problems;
}

/** The hub's side of the conversation. */
function conversation(page: Page) {
  const received = (type: string) => page.evaluate((wanted) => (window as unknown as HubWindow).received.filter((message) => message.type === wanted), type);
  return {
    frame: page.frameLocator("#machine"),
    received,
    send: (message: Message) => page.evaluate((value) => (window as unknown as HubWindow).send(value), message),
    last: async (type: string) => (await received(type)).at(-1),
    expectLast: (type: string, value: Record<string, unknown>) => expect.poll(async () => (await received(type)).at(-1)).toMatchObject(value),
    result: (requestId: number) => expect.poll(async () => (await received("open-result")).filter((message) => message.requestId === requestId)),
    show: (visible: boolean) => page.evaluate((value) => {
      document.getElementById("machine")!.style.display = value ? "" : "none";
      (window as unknown as HubWindow).send({ type: "visibility", visible: value });
    }, visible),
    inFrame: <T>(expression: string) => page.frame({ url: (url) => url.port === String(framePort) })!.evaluate(expression) as Promise<T>,
  };
}

async function openHub(page: Page, init: Record<string, unknown> = {}, query = "") {
  await page.goto(`${hubUrl}?init=${encodeURIComponent(JSON.stringify(init))}${query}`);
  return conversation(page);
}

const open = (requestId: number, name: string, cwd = name) => ({ type: "open-project", requestId, projectRoot: at(name), cwd: at(cwd), label: name });

test("uses the hub's bottom bar instead of its own, and keeps its own when opened directly", async ({ page, isMobile }) => {
  test.skip(isMobile, "The bottom bar is hidden on phones");
  const problems = await prepare(page, undefined, { "pi-web:bottom-bar:v1": [project("alpha")] });
  const { frame, last, received, expectLast, send } = await openHub(page, { barProjects: [at("beta")] });
  await expectLast("active", { projectRoot: at("alpha"), cwd: at("alpha"), label: "alpha", dark: false });
  expect(await last("ready")).toMatchObject({ source: "pi-web-hub", protocol: 1, version: expect.stringMatching(/^\d+\.\d+/) });
  await expect(frame.locator(".project-rail-tab")).toHaveCount(2);
  await expect(frame.getByRole("navigation", { name: "Pinned projects" })).toHaveCount(0);

  // The rail's menu is about the hub's bar.
  const menu = async (name: string) => {
    await frame.locator(".project-rail-tab", { hasText: name }).first().click({ button: "right" });
    return frame.getByRole("menuitem", { name: /bottom bar/ });
  };
  await expect(await menu("beta")).toHaveText("Remove from bottom bar");
  await page.keyboard.press("Escape");
  await (await menu("alpha")).click();
  expect(await received("toggle-bar")).toMatchObject([{ projectRoot: at("alpha"), cwd: at("alpha"), label: "alpha" }]);
  // Nothing changes until the hub says so; a full bar counts all machines.
  await send({ type: "bar", barProjects: [at("beta")], barFull: true });
  const full = await menu("alpha");
  await expect(full).toHaveText("Add to bottom bar");
  await expect(full).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");
  await expect(await menu("beta")).not.toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");
  expect(problems).toEqual([]);

  // The same port in a tab of its own is the ordinary pi-web.
  await page.goto(frameUrl);
  await expect(page.getByRole("navigation", { name: "Pinned projects" }).locator(".project-bottom-select")).toHaveCount(1);
  expect(await page.evaluate("Object.getOwnPropertyNames(document).filter((name) => /visib|hidden|focus/i.test(name))")).toEqual([]);
  expect(problems).toEqual([]);
});

test("opens a project for the hub and says how that went", async ({ page, isMobile }) => {
  test.skip(isMobile, "Uses the project rail");
  const problems = await prepare(page, [project("alpha"), project("beta", "beta-worktree"), project("delta", "removed-worktree")]);
  const session = { id: "s1", cwd: at("beta"), projectRoot: at("beta"), path: "/tmp/s1.jsonl", firstMessage: "Main checkout chat", created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 1 };
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [session], runningSessionIds: [] } }));
  await page.route("**/api/worktrees?*", (route) => new URL(route.request().url()).searchParams.get("cwd")!.startsWith(at("beta")) ? route.fulfill({ json: {
    projectRoot: at("beta"), isGit: true, isTopLevel: true, worktrees: [{ path: at("beta"), branch: "main", isMain: true }, { path: at("beta-worktree"), branch: "feature", isMain: false }],
  } }) : route.continue());
  const { frame, send, result, received, expectLast } = await openHub(page);
  await expectLast("active", { projectRoot: at("alpha") });
  const active = frame.locator(".project-rail-tab.is-active");

  // An open project keeps the folder it is in, whatever the hub remembers.
  await send(open(1, "beta"));
  await result(1).toEqual([expect.objectContaining({ ok: true })]);
  await expectLast("active", { projectRoot: at("beta"), cwd: at("beta-worktree"), label: "beta" });
  await expect(active).toContainText("beta");
  // Its conversation in the main checkout moves the project there.
  await frame.getByText("Main checkout chat").first().click();
  await expectLast("active", { projectRoot: at("beta"), cwd: at("beta"), label: "beta" });

  await send(open(10, "delta"));
  await result(10).toEqual([expect.objectContaining({ ok: true })]);
  await expectLast("active", { projectRoot: at("delta"), cwd: at("delta"), label: "delta" });

  // A closed one opens where the hub says, or in its root when that folder is gone.
  await send(open(11, "gamma", "beta-worktree"));
  await result(11).toEqual([expect.objectContaining({ ok: true })]);
  await expectLast("active", { projectRoot: at("gamma"), cwd: at("beta-worktree"), label: "gamma" });
  await frame.getByRole("button", { name: "Close gamma", exact: true }).click({ force: true });
  await expect(frame.locator(".project-rail-tab", { hasText: "gamma" })).toHaveCount(0);
  await send(open(2, "gamma", "removed-worktree"));
  await result(2).toEqual([expect.objectContaining({ ok: true })]);
  await expectLast("active", { projectRoot: at("gamma"), cwd: at("gamma"), label: "gamma" });
  await expect(active).toContainText("gamma");

  await send(open(3, "missing"));
  await result(3).toEqual([expect.objectContaining({ ok: false, reason: `Directory does not exist: ${at("missing")}` })]);
  await expect(active).toContainText("gamma");

  // Without an answer the hub still gets words for the user.
  await page.route("**/api/cwd/validate", (route) => route.abort());
  await send(open(4, "alpha"));
  await result(4).toEqual([expect.objectContaining({ ok: false, reason: expect.stringMatching(/could not be opened/) })]);
  expect((await received("active")).filter((message) => message.projectRoot === at("missing"))).toEqual([]);
  expect(problems).toEqual([]);
});

test("of two projects opened quickly the second one wins", async ({ page, isMobile }) => {
  test.skip(isMobile, "Uses the project rail");
  await prepare(page);
  const { frame, send, result, received, expectLast } = await openHub(page);
  await expectLast("active", { projectRoot: at("alpha") });
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  await page.route("**/api/cwd/validate", async (route) => {
    if (route.request().postDataJSON().cwd === at("beta-worktree")) await held;
    await route.continue().catch(() => {});
  });
  const asked = page.waitForRequest((request) => request.url().endsWith("/api/cwd/validate") && request.postDataJSON().cwd === at("beta-worktree"));
  await send(open(1, "beta"));
  await asked;
  await send(open(2, "gamma"));
  await result(2).toEqual([expect.objectContaining({ ok: true })]);
  release();
  await result(1).toEqual([expect.objectContaining({ ok: false, reason: "superseded" })]);
  await expect(frame.locator(".project-rail-tab.is-active")).toContainText("gamma");
  await expectLast("active", { projectRoot: at("gamma") });
  expect((await received("active")).some((message) => message.projectRoot === at("beta"))).toBe(false);
});

for (const reloaded of [false, true]) test(`a project requested while the page loads is opened${reloaded ? " instead of the session in its address" : ""}`, async ({ page, isMobile }) => {
  test.skip(isMobile, "Uses the project rail");
  await prepare(page);
  const session = { id: "s1", cwd: at("alpha"), projectRoot: at("alpha"), path: "/tmp/s1.jsonl", firstMessage: "Alpha chat", created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 1 };
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [session], runningSessionIds: [] } }));
  // The shared project list arrives after the request, and changes the rail.
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  await page.context().route("**/api/projects", async (route) => {
    await held;
    await route.fulfill({ json: { id: "late", revision: 3, projects: ["alpha", "beta", "gamma"].map((name) => ({ projectRoot: at(name), label: name })) } });
  });
  await page.addInitScript((message) => {
    window.addEventListener("message", (event) => {
      const hub = window as unknown as HubWindow;
      if (event.data?.type === "ready" && hub.send) hub.send(message);
    });
  }, open(1, "gamma"));
  const { frame, result, expectLast } = await openHub(page, {}, reloaded ? "&path=/?session=s1" : "");
  await result(1).toContainEqual(expect.objectContaining({ ok: true }));
  release();
  await expect(frame.locator(".project-rail-tab")).toHaveCount(3);
  await page.waitForTimeout(500);
  await expect(frame.locator(".project-rail-tab.is-active")).toContainText("gamma");
  await expectLast("active", { projectRoot: at("gamma"), cwd: at("gamma") });
});

test("passes on the bottom bar's shortcuts from a terminal and a text field, not from under a dialog", async ({ page, isMobile }) => {
  test.skip(isMobile, "Keyboard shortcuts");
  const cwd = at("alpha");
  const terminal = {
    id: "t1", title: "Shell", provider: "shell", state: "running", exitCode: null, cwd, pid: 1, permissionMode: "confirm", launchMode: "new", noAltScreen: false, cols: 80, rows: 24,
    createdAt: "2026-08-03T00:00:00.000Z", endedAt: null, signal: null, bufferBytes: 0, bufferTruncated: false, history: [],
  };
  await prepare(page, undefined, {
    [`pi-web:workspace-tabs:${encodeURIComponent(cwd)}`]: { tabs: [{ id: "terminal:t1", label: "Shell", kind: "terminal", terminalId: "t1", cwd, status: "running" }], activeId: "pi", split: null },
  });
  const typed: string[] = [];
  const sizes: { cols: number; rows: number }[] = [];
  await page.routeWebSocket("**/api/terminals/t1/stream", (socket) => { socket.onMessage((data) => typed.push(String(data))); });
  await page.route(/\/api\/terminals(\/|\?)/, (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/resize")) sizes.push(route.request().postDataJSON());
    return route.fulfill({ json: pathname === "/api/terminals" ? { cwd, terminals: [terminal], stats: null } : { terminal } });
  });
  const { frame, received, expectLast, show, inFrame } = await openHub(page);
  await expectLast("active", { projectRoot: cwd });
  await frame.getByRole("tab", { name: "Shell" }).click();
  await frame.locator(".agent-terminal-xterm .xterm-screen").click();
  await expect(frame.locator(".xterm-helper-textarea")).toBeFocused();
  await page.keyboard.type("ls");
  await expect.poll(() => typed.join("")).toBe("ls");
  await page.keyboard.press("Control+Alt+2");
  await expect.poll(() => received("shortcut")).toMatchObject([{ index: 1 }]);
  // Option+digit alone belongs to the terminal.
  await page.keyboard.press("Alt+3");
  expect(typed.join("").replace(/\x1b3|£|3/, "")).toBe("ls");

  // Hiding the frame leaves the terminal its size and its connection.
  await expect.poll(() => sizes.length).toBeGreaterThan(0);
  const size = sizes.at(-1)!;
  await show(false);
  await page.waitForTimeout(400);
  await show(true);
  await page.waitForTimeout(400);
  expect(sizes.at(-1)).toEqual(size);
  await frame.locator(".agent-terminal-xterm .xterm-screen").click();
  await page.keyboard.type("x");
  await expect.poll(() => typed.at(-1)).toBe("x");

  await frame.getByRole("tab", { name: "TianForge pi" }).click();
  const input = frame.getByPlaceholder("Message… Type / for commands, @ for files");
  await input.fill("draft");
  await page.keyboard.press("Control+Alt+9");
  await expect.poll(() => received("shortcut")).toMatchObject([{ index: 1 }, { index: 8 }]);
  expect(await inFrame(`(() => {
    const press = (init) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ctrlKey: true, altKey: true, code: "Digit1", key: "1", ...init }));
    return [press({ isComposing: true }), press({ modifierAltGraph: true }), press({ metaKey: true })];
  })()`)).toEqual([true, true, true]);
  await page.keyboard.press("Control+,");
  await expect(frame.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await page.keyboard.press("Control+Alt+3");
  await page.keyboard.press("Escape");
  await expect(input).toHaveValue("draft");
  expect(await received("shortcut")).toHaveLength(2);
});

test("asks the hub before losing unsaved files, and reports them", async ({ page, isMobile }) => {
  test.skip(isMobile, "Uses the file panel");
  writeFileSync(join(at("alpha"), "note.txt"), "saved\n");
  await prepare(page);
  const { frame, send, received, result, last, expectLast } = await openHub(page);
  await expectLast("active", { projectRoot: at("alpha") });
  const unsaved = async (requestId: number) => {
    await send({ type: "can-unload", requestId });
    await expectLast("unload-state", { requestId });
    return (await last("unload-state"))!.dirty;
  };
  expect(await unsaved(1)).toBe(false);
  await frame.getByRole("button", { name: "Show file panel" }).click();
  await frame.locator(`[data-file-path="${join(at("alpha"), "note.txt")}"]`).click();
  await frame.getByRole("button", { name: "Edit file" }).click();
  const editor = frame.getByRole("textbox", { name: "Edit note.txt" });
  await editor.fill("edited\n");
  let dialogs = 0;
  page.on("dialog", (dialog) => { dialogs += 1; void dialog.dismiss(); });
  expect(await unsaved(2)).toBe(true);

  // Declined: the project stays, and the hub can stay silent.
  await send(open(5, "beta"));
  await expectLast("confirm", { message: "Discard unsaved changes to 1 open file?" });
  await send({ type: "confirm-result", requestId: (await last("confirm"))!.requestId, ok: false });
  await result(5).toEqual([expect.objectContaining({ ok: false, reason: "cancelled" })]);
  await expect(editor).toHaveValue("edited\n");

  // A dialog left open when the hub shows another machine counts as declined.
  await send(open(6, "beta"));
  await expect.poll(async () => (await received("confirm")).length).toBe(2);
  await send({ type: "visibility", visible: false });
  await result(6).toEqual([expect.objectContaining({ ok: false, reason: "cancelled" })]);
  await send(open(7, "beta"));
  await result(7).toEqual([expect.objectContaining({ ok: false, reason: "cancelled" })]);
  expect(await received("confirm")).toHaveLength(2);
  expect(await unsaved(3)).toBe(true);
  await send({ type: "visibility", visible: true });

  await send(open(8, "beta"));
  await expect.poll(async () => (await received("confirm")).length).toBe(3);
  await send({ type: "confirm-result", requestId: (await last("confirm"))!.requestId, ok: true });
  await result(8).toEqual([expect.objectContaining({ ok: true })]);
  expect(await unsaved(4)).toBe(false);
  expect(dialogs).toBe(0);
});

test("confirms a Git discard and asks for a stash message through the hub", async ({ page, isMobile }) => {
  test.skip(isMobile, "Uses Git Review");
  const repo = mkdtempSync(join(root, "repo-"));
  const file = join(repo, "tracked.txt");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  writeFileSync(file, "committed\n");
  git("add", ".");
  git("commit", "-q", "--no-verify", "-m", "init");
  writeFileSync(file, "changed\n");
  await prepare(page, [{ ...project("alpha"), id: repo, projectRoot: repo, cwd: repo, label: "repo" }]);
  const { frame, send, received, last, expectLast } = await openHub(page);
  await expectLast("active", { projectRoot: repo });
  await frame.getByRole("button", { name: "Show file panel" }).click();
  await frame.getByRole("button", { name: "Open Git Review" }).click();
  const discard = frame.getByTitle("Discard this file's changes (saved as a Git stash)");
  await discard.click({ force: true });
  await expectLast("confirm", { message: expect.stringContaining("Discard changes to this file?") });
  // Without the protocol's envelope it is no answer.
  await page.evaluate((port) => (document.getElementById("machine") as HTMLIFrameElement).contentWindow!.postMessage({ type: "confirm-result", requestId: 1, ok: true }, `http://127.0.0.1:${port}`), framePort);
  await send({ type: "confirm-result", requestId: (await last("confirm"))!.requestId, ok: false });
  await page.waitForTimeout(300);
  expect(readFileSync(file, "utf8")).toBe("changed\n");

  const stash = frame.getByTitle("Save tracked, staged, and untracked changes, then clean the worktree");
  await frame.getByRole("button", { name: "Branch", exact: true }).click();
  await stash.click();
  await expectLast("prompt", { message: expect.stringContaining("stash message"), value: "" });
  await send({ type: "prompt-result", requestId: (await last("prompt"))!.requestId, value: "from the hub" });
  await expect.poll(() => git("stash", "list")).toContain("from the hub");
  expect(readFileSync(file, "utf8")).toBe("committed\n");

  writeFileSync(file, "changed again\n");
  await frame.getByRole("button", { name: "Changes", exact: true }).click();
  await frame.getByTitle("Refresh", { exact: true }).last().click();
  await discard.click({ force: true });
  await expect.poll(async () => (await received("confirm")).length).toBe(2);
  await send({ type: "confirm-result", requestId: (await last("confirm"))!.requestId, ok: true });
  await expect.poll(() => readFileSync(file, "utf8")).toBe("committed\n");
});

test("a hidden page knows that nobody looks at it", async ({ page, isMobile }) => {
  test.skip(isMobile, "Uses the project rail");
  const session = { id: "s1", cwd: at("alpha"), projectRoot: at("alpha"), path: "/tmp/s1.jsonl", firstMessage: "Alpha chat", created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 60 };
  const problems = await prepare(page, [project("alpha", "alpha", "s1"), project("beta")]);
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [session], runningSessionIds: [] } }));
  await page.route(/\/api\/sessions\/s1(\?|\/)/, (route) => route.fulfill({ json: {
    running: false, agentState: { running: false }, sessionId: "s1", info: session, filePath: session.path, tree: [], leafId: "e59", modified: session.modified,
    context: { entryIds: Array.from({ length: 60 }, (_, i) => `e${i}`), messages: Array.from({ length: 60 }, (_, i) => ({ role: "user", content: `Question ${i}`, timestamp: i })) },
  } }));
  const notification = { id: "n1", kind: "pi", event: "completed", targetId: "s1", cwd: at("alpha"), projectRoot: at("alpha"), title: "Alpha chat", createdAt: Date.now(), read: false };
  let push!: () => void;
  const pushed = new Promise<void>((done) => { push = done; });
  await page.route("**/api/agent/running/events", async (route) => {
    await pushed;
    await route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ type: "notifications", notifications: [notification], unread: 1 })}\n\n` });
  });
  const read: unknown[] = [];
  await page.route("**/api/notifications/read", (route) => { read.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  const { frame, show, expectLast, inFrame } = await openHub(page);
  await expectLast("active", { projectRoot: at("alpha") });
  const question = frame.getByText("Question 20", { exact: true });
  await expect(frame.getByText("Question 59", { exact: true })).toBeInViewport();
  await question.evaluate((element) => element.scrollIntoView({ block: "center", behavior: "instant" }));
  await frame.getByPlaceholder("Message… Type / for commands, @ for files").fill("draft");
  await page.waitForTimeout(300);
  const top = () => question.evaluate((element) => Math.round(element.getBoundingClientRect().top));
  const before = await top();
  await inFrame(`window.changes = []; document.addEventListener("visibilitychange", () => changes.push(document.visibilityState))`);
  expect(await inFrame("[document.visibilityState, document.hidden, document.hasFocus()]")).toEqual(["visible", false, true]);

  await show(false);
  await expect.poll(() => inFrame("[document.visibilityState, document.hidden, document.hasFocus()]")).toEqual(["hidden", true, false]);
  push();
  await expect.poll(() => inFrame("document.title")).toContain("1");
  await page.waitForTimeout(500);
  expect(read).toEqual([]);

  await show(true);
  expect(await inFrame("window.changes")).toEqual(["hidden", "visible"]);
  await expect(question).toBeInViewport();
  await page.waitForTimeout(800);
  expect(Math.abs(await top() - before)).toBeLessThan(40);
  await expect(frame.getByPlaceholder("Message… Type / for commands, @ for files")).toHaveValue("draft");
  await frame.getByPlaceholder("Message… Type / for commands, @ for files").click();
  await expect.poll(() => read.length).toBeGreaterThan(0);
  expect(problems).toEqual([]);
});

test("a page loaded while hidden is an ordinary desktop page once it is shown", async ({ page, isMobile }) => {
  test.skip(isMobile, "The desktop layout");
  await prepare(page, undefined, { "pi-right-panel-w": 500 });
  const { frame, show, expectLast, inFrame } = await openHub(page, { visible: false }, "&hidden");
  await expectLast("active", { projectRoot: at("alpha") });
  expect(await inFrame("innerWidth")).toBe(0);
  await show(true);
  await expect(frame.getByRole("navigation", { name: "Project workspaces" })).toBeVisible();
  await expect(frame.getByRole("searchbox", { name: "Search Pi sessions" })).toBeInViewport();
  await expect(frame.getByRole("navigation", { name: "Mobile navigation" })).toHaveCount(0);
  await frame.getByRole("button", { name: "Show file panel" }).click();
  await expect.poll(async () => (await frame.locator(".right-panel-container").boundingBox())!.width).toBeCloseTo(500, -1);
});

test("leaves out what only works outside the hub", async ({ page, isMobile }) => {
  test.skip(isMobile, "The project rail Settings button is desktop-only");
  await prepare(page);
  await page.route("**/api/access", (route) => route.fulfill({ json: { protocol: "http", listenHost: "127.0.0.1", port: machinePort, passwordRequired: false, addresses: [] } }));
  const visit = async (view: Page | ReturnType<Page["frameLocator"]>) => {
    await view.getByRole("button", { name: "Settings", exact: true }).first().click();
    const dialog = view.getByRole("dialog", { name: "Settings" });
    await dialog.getByRole("button", { name: "Devices" }).click();
    await expect(dialog.getByText("Hub: Test hub").first()).toBeVisible();
    const disconnect = await dialog.getByRole("button", { name: /Disconnect/ }).count();
    await dialog.getByRole("button", { name: "Remote access" }).click();
    await expect(dialog.getByText("No usable LAN or Tailscale address was found", { exact: false })).toBeVisible();
    const connect = await dialog.getByRole("heading", { name: "Connect to a hub" }).count();
    await dialog.getByRole("button", { name: "Close settings" }).click();
    await view.getByRole("button", { name: "Workspace activity" }).first().click();
    await expect(view.getByTestId("activity-overview")).toBeVisible();
    return { disconnect, connect };
  };
  const { frame, expectLast } = await openHub(page);
  await expectLast("active", { projectRoot: at("alpha") });
  expect(await visit(frame)).toEqual({ disconnect: 0, connect: 0 });
  await expect(frame.getByText("Notify this device")).toHaveCount(0);
  await page.goto(frameUrl);
  expect(await visit(page)).toEqual({ disconnect: 1, connect: 1 });
  await expect(page.getByText("Notify this device").first()).toBeVisible();
});

test("on a phone the project button opens the hub's switcher, which can open the page's own menu", async ({ page, isMobile }) => {
  test.skip(!isMobile, "The mobile header");
  const problems = await prepare(page);
  const { frame, send, received, expectLast } = await openHub(page);
  await expectLast("active", { projectRoot: at("alpha") });
  const menu = frame.getByRole("menu", { name: "Project workspaces" });
  await frame.getByRole("button", { name: "Switch project" }).click();
  await expect.poll(() => received("open-switcher")).toHaveLength(1);
  await expect(menu).toHaveCount(0);
  await expect(frame.getByRole("complementary", { name: "Install TianForge on this phone" })).toHaveCount(0);
  await send({ type: "open-project-menu" });
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem").filter({ hasText: "beta" }).click();
  await expectLast("active", { projectRoot: at("beta") });
  await expect(menu).toHaveCount(0);
  expect(problems).toEqual([]);

  await page.goto(frameUrl);
  await page.getByRole("button", { name: "Dismiss install tip" }).click();
  await page.getByRole("button", { name: "Switch project" }).click();
  await expect(page.getByRole("menu", { name: "Project workspaces" })).toBeVisible();
  await page.getByRole("button", { name: "Switch project" }).click();
  await expect(page.getByRole("menu", { name: "Project workspaces" })).toHaveCount(0);
});
