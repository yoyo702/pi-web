import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { devices, expect, type BrowserContext, type FrameLocator, type Locator, type Page, test as base } from "@playwright/test";
import { answerAppDialogs } from "./support/dialogs";
import { HUB_PASSWORD, createHub, frameOf } from "./support/hub";
import { createRelay, createRepository, createServer } from "./support/server";

const test = base.extend({ context: async ({ context }, run) => { await answerAppDialogs(context); await run(context); } });

/**
 * The hub with two real pi-web servers, connected and used through their pages
 * like a user does it. Not part of `npm run test:e2e`: `npm run test:e2e:hub-real`.
 *
 * Nothing here is the user's: homes, projects, build folders and ports are of
 * this run only. The terminals are plain shells; no agent or model is started.
 */
const JSZip = createRequire(__filename)("jszip") as new () => { file(name: string, content: string): void; generateAsync(options: { type: "nodebuffer" }): Promise<Buffer> };

const basePort = Number(process.env.PI_WEB_E2E_PORT ?? "30142") + 400;
const DIST = ".next-hub-real";
const PROJECTS = { dev1: ["app", "api", "site"], dev2: ["app", "docs"] } as const;
type Name = keyof typeof PROJECTS;
const MACHINE_PASSWORD = "machine-password";
/** The tabs in the order in which the first test adds them. */
const TABS = (Object.keys(PROJECTS) as Name[]).flatMap((name) => PROJECTS[name].map((label) => ({ name, label })));

let root: string;
let hub: ReturnType<typeof createHub>;
const machines = {} as Record<Name, ReturnType<typeof createServer>>;
/** Between the hub and dev2. */
const relayPort = basePort + 25;
const relay = createRelay(relayPort, basePort + 21);
const repositories = {} as Record<Name, ReturnType<typeof createRepository>[]>;

// One story: the later tests use the machines and tabs of the first.
test.describe.configure({ mode: "serial" });
// Nothing is mocked here, so also where playwright.webkit.config.ts turns them off.
test.use({ viewport: { width: 1360, height: 860 }, serviceWorkers: "allow" });

const at = (name: Name, label: string, ...path: string[]) => join(root, name, "projects", label, ...path);

test.beforeAll(async ({ playwright }) => {
  // All pages are compiled here for the first time.
  test.setTimeout(300_000);
  rmSync(resolve(DIST), { recursive: true, force: true });
  root = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-e2e-hub-real-")));
  for (const [index, name] of (Object.keys(PROJECTS) as Name[]).entries()) {
    const home = join(root, name);
    mkdirSync(home);
    writeFileSync(join(home, ".gitconfig"), "[user]\nname = Test\nemail = test@example.com\n");
    repositories[name] = PROJECTS[name].map((label) => { mkdirSync(at(name, label), { recursive: true }); return createRepository(at(name, label)); });
    machines[name] = createServer({ script: "server/pi-web-server.js", port: basePort + 20 + index, home, env: {
      PI_WEB_NEXT_DIST_DIR: `${DIST}/${name}`, PI_WEB_INSTANCE_NAME: name, PI_WEB_SCHEDULER_DISABLED: "1", ...(name === "dev1" && { PI_WEB_PASSWORD: MACHINE_PASSWORD }),
    } });
  }
  writeConversation(at("dev1", "app"));
  await relay.join();
  hub = createHub(basePort, basePort + 10, [], `${DIST}/hub`, "frames");
  await Promise.all([hub.start(), ...Object.values(machines).map((machine) => machine.start())]);
  // Their projects, as if they had been opened before.
  const request = await playwright.request.newContext();
  for (const name of Object.keys(PROJECTS) as Name[]) {
    await signIn(request, name);
    for (const label of PROJECTS[name]) await direct(request, name, "POST", "cwd/validate", { cwd: at(name, label) });
    await direct(request, name, "PATCH", "projects", { changes: PROJECTS[name].map((label) => ({ type: "add", projectRoot: at(name, label), label })) });
  }
  await request.dispose();
});

test.afterAll(async () => {
  await Promise.all([hub?.stop(), ...Object.values(machines).map((machine) => machine.stop()), relay.cut()]);
  if (root) rmSync(root, { recursive: true, force: true });
  rmSync(resolve(DIST), { recursive: true, force: true });
});

/** What must not happen on any page: errors in the code, and React's warnings about real mistakes. */
const problems: string[] = [];
test.beforeEach(({ context }) => {
  problems.length = 0;
  context.on("weberror", (error) => problems.push(String(error.error())));
  context.on("console", (message) => { if (/same key|hydrat|Maximum update/i.test(message.text())) problems.push(message.text()); });
});
test.afterEach(() => { expect(problems).toEqual([]); });

/** A long Pi conversation, as pi saves it. */
function writeConversation(cwd: string) {
  const folder = join(root, "dev1", ".pi", "agent", "sessions", `--${cwd.replace(/^\//, "").replaceAll("/", "-")}--`);
  mkdirSync(folder, { recursive: true });
  const id = "0197c0de-0000-7000-8000-000000000001";
  const timestamp = "2026-08-03T00:00:00.000Z";
  const lines: object[] = [{ type: "session", version: 3, id, timestamp, cwd }];
  for (let index = 0; index < 40; index++) {
    const message = index % 2 ? { role: "assistant", content: [{ type: "text", text: `Answer ${index}\n\n${"A line of the answer.\n\n".repeat(6)}` }], provider: "test", model: "none", stopReason: "stop" } : { role: "user", content: `Question ${index}` };
    lines.push({ type: "message", id: String(index + 1).padStart(8, "0"), parentId: index ? String(index).padStart(8, "0") : null, timestamp, message: { ...message, timestamp: Date.parse(timestamp) + index } });
  }
  writeFileSync(join(folder, `2026-08-03T00-00-00-000Z_${id}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

type Requests = BrowserContext["request"];

/** Straight to the machine, not through the hub. */
async function direct<T = Record<string, unknown>>(request: Requests, name: Name, method: string, path: string, data?: unknown): Promise<T> {
  const { url } = machines[name];
  const answer = await request.fetch(`${url}/api/${path}`, { method, data, headers: { Origin: url } });
  if (!answer.ok()) throw new Error(`${name} ${method} ${path}: ${answer.status()} ${await answer.text()}`);
  return answer.status() === 204 ? null as T : answer.json();
}
async function signIn(request: Requests, name: Name) {
  if (name === "dev1") await direct(request, name, "POST", "auth/login", { password: MACHINE_PASSWORD });
}
const startShell = async (request: Requests, name: Name, label: string) => (await direct<{ terminal: { id: string } }>(request, name, "POST", "terminals", { provider: "shell", cwd: at(name, label) })).terminal.id;

const tabs = (page: Page) => page.getByRole("navigation", { name: "Pinned projects" }).locator(".project-bottom-select");
const tab = (page: Page, name: Name, label: string) => tabs(page).nth(TABS.findIndex((entry) => entry.name === name && entry.label === label));
const machinePage = (page: Page, name: Name) => page.frameLocator(`iframe[title="${name}"]`);
const card = (page: Page) => page.locator(".hub-card").filter({ visible: true });
const terminalText = (frame: FrameLocator) => frame.locator(".agent-terminal .xterm-rows").filter({ visible: true });
const terminalStatus = (frame: FrameLocator) => frame.locator(".agent-terminal-status").filter({ visible: true });

/** The one page on screen is this machine's, with this project open, and its tab is highlighted. */
async function shows(page: Page, name: Name, label: string) {
  await expect(page.locator("iframe").filter({ visible: true })).toHaveAttribute("title", name);
  await expect(page.locator(".project-bottom-tab.is-active .project-bottom-select")).toHaveAttribute("aria-label", new RegExp(`^${name} · ${label}\\.`));
  await expect(machinePage(page, name).locator(".project-rail-tab.is-active")).toContainText(label);
}

async function openHub(page: Page) {
  await hub.signIn(page.request);
  await page.goto(`${hub.url}/hub`);
  await expect(tabs(page)).toHaveCount(TABS.length);
}

async function openSettings(page: Page, name: Name, section: string) {
  await signIn(page.request, name);
  await page.goto(machines[name].url);
  await page.getByRole("button", { name: "Settings" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: section }).click();
  return dialog;
}

/** Creates a link on the machine's own page. The one of dev2 leads through the relay. */
async function createLink(context: BrowserContext, name: Name) {
  const page = await context.newPage();
  const dialog = await openSettings(page, name, "Remote access");
  await dialog.getByRole("button", { name: "Connect to a hub" }).click();
  const link = await dialog.getByText(/\/hub-link#token=/).textContent();
  await page.close();
  return name === "dev2" ? link!.replace(machines.dev2.url, `http://127.0.0.1:${relayPort}`) : link!;
}

async function railMenu(frame: FrameLocator, label: string, item: string) {
  await frame.locator(".project-rail-tab").filter({ hasText: label }).click({ button: "right" });
  await frame.getByRole("menuitem", { name: item }).click();
}

/** Starts a shell from the rail's menu, in the page as it is. */
async function newTerminal(frame: FrameLocator, label: string) {
  await railMenu(frame, label, "New terminal");
  await frame.getByRole("dialog", { name: "New terminal" }).getByRole("button", { name: "Open Terminal" }).click();
  await expect(terminalStatus(frame)).toHaveText("Running");
}

async function type(page: Page, frame: FrameLocator, command: string) {
  await frame.locator(".agent-terminal .xterm-screen").filter({ visible: true }).click();
  await page.keyboard.type(`${command}\n`);
}

/** Answers the browser's dialogs with `answers` in turn, the last one for all others too, and keeps their texts. */
function answerDialogs(page: Page, answers: boolean[]) {
  const texts: string[] = [];
  page.on("dialog", (dialog) => {
    const ok = answers[Math.min(texts.length, answers.length - 1)];
    texts.push(dialog.message());
    void (ok ? dialog.accept() : dialog.dismiss());
  });
  return texts;
}

test("single-origin workspace opens real projects from both nodes without frames", async ({ page, browser, browserName }) => {
  test.setTimeout(180_000);
  const native = createHub(basePort + 30, basePort + 31, [], `${DIST}/native`, "hub");
  let fixture: { id: string; revision: number } | undefined;
  try {
    await native.start();
    const request = page.request;
    await native.signIn(request);
    for (const name of ["dev1", "dev2"] as const) {
      await signIn(request, name);
      if (name === "dev1") {
        const saved = await direct<{ groups: { id: string; name: string; revision: number }[] }>(request, "dev1", "PATCH", "project-groups",
          { action: "save", name: "Backend", projectRoots: [at("dev1", "api")] });
        fixture = saved.groups.find(group => group.name === "Backend");
      }
      const { token } = await direct<{ token: string }>(request, name, "POST", "hub-link/create", {});
      await native.api(request, "POST", "machines", { link: machines[name].url + "/hub-link#token=" + token });
    }
    const origins = new Set<string>();
    page.on("request", req => { if (req.url().startsWith("http")) origins.add(new URL(req.url()).origin); });
    await page.goto(native.url + "/hub");
    const rail = page.locator(".project-rail-tab:not(.bot-section *)");
    await expect(rail).toHaveCount(5, { timeout: 60000 });
    const order = (await native.api(request,"GET","state")).machines.map(m => m.id);
    // WebKit bypasses Playwright route mocks for controlled pages. Exercise
    // the actual session API with a worker, cookies and the real Hub gateway.
    const phone = await browser.newContext({ ...devices[browserName === "webkit" ? "iPhone 13" : "Pixel 7"], serviceWorkers: "allow" });
    try {
      await native.signIn(phone.request);
      const mobile = await phone.newPage();
      await mobile.goto(native.url + "/hub");
      await mobile.waitForFunction(() => !!navigator.serviceWorker.controller, undefined, { timeout: 30000 });
      await mobile.reload();
      expect(await mobile.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
      const answer = await mobile.evaluate(async machine => {
        const response = await fetch("/api/hub/nodes/" + machine + "/api/sessions/0197c0de-0000-7000-8000-000000000001");
        if (!response.ok) return response.status;
        return (await response.json()).context.messages.at(-1).content[0].text;
      }, order[0]);
      expect(answer).toContain("Answer 39");
    } finally { await phone.close(); }
    const originalRail = await page.locator(".project-rail").elementHandle();
    const originalBar = await page.locator(".hub-bar").elementHandle();
    const panel = page.getByRole("dialog", { name: "Projects and machines" });
    const backend = page.locator('.project-rail-group[aria-label="Project group Backend"]');
    await expect(backend.locator(".project-rail-tab")).toHaveCount(1);
    await expect(backend).toContainText("api");
    await page.locator(".hub-workspace").evaluate(el => el.setAttribute("data-unsaved", ""));
    page.once("dialog", dialog => dialog.dismiss());
    await page.getByRole("button", { name: "dev2 · docs", exact: true }).click();
    await expect(page.locator(".hub-workspace")).toHaveAttribute("data-machine", order[0]!);
    await page.locator(".hub-workspace").evaluate(el => el.removeAttribute("data-unsaved"));
    await page.getByRole("button", { name: "dev2 · docs", exact: true }).click();
    await expect(page.locator(".hub-workspace")).toHaveAttribute("data-machine", order[1]!, { timeout: 30000 });
    await expect(rail).toHaveCount(5, { timeout: 60000 });
    expect(await originalRail!.evaluate(el => el.isConnected)).toBe(true);
    expect(await originalBar!.evaluate(el => el.isConnected)).toBe(true);
    await expect(page.locator(".project-rail-tab.is-active")).toContainText("docs");
    await page.getByRole("button", { name: "dev2 · docs", exact: true }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Move to group…" }).click();
    await page.locator(".project-group-picker").getByRole("button", { name: "Backend" }).click();
    await expect(backend.locator(".project-rail-tab")).toHaveCount(2);
    const shared = await native.api(request, "GET", "state");
    expect(shared.catalog?.groups[0].projectRoots).toHaveLength(2);
    await backend.getByRole("button", { name: "Edit project group Backend" }).click();
    await page.getByLabel("Project group name").fill("Stale edit");
    await native.api(request, "POST", "catalog", { action: "save", name: "Other device", projectRoots: [], base: shared.catalog!.revision });
    await expect(page.locator('.project-rail-group[aria-label="Project group Other device"]')).toBeVisible();
    await page.locator(".project-group-editor").getByRole("button", { name: /Save/ }).click();
    await expect(page.locator(".project-group-editor")).toContainText("Reopen the editor");
    await page.locator(".project-group-editor").getByRole("button", { name: "Cancel" }).click();
    const source = await direct<{groups:{projectRoots:string[]}[]}>(request,"dev1","GET","project-groups");
    expect(source.groups[0].projectRoots).toEqual([at("dev1","api")]);
    for (const [index, name] of (["dev1", "dev2"] as const).entries()) {
      const projectRoot = at(name, "app");
      await native.api(request, "POST", "bar", { action: "add", machineId: order[index], projectRoot, cwd: projectRoot, label: "app" });
    }
    await expect(tabs(page)).toHaveCount(2);
    await expect(backend).toContainText("api");
    await backend.locator(".project-group-toggle").click();
    await expect(backend.locator(".project-rail-tab")).toHaveCount(0);
    await tabs(page).first().click();
    await expect(page.locator(".hub-workspace")).toHaveAttribute("data-machine", order[0]!, { timeout: 30000 });
    await expect(page.locator(".project-rail-tab.is-active")).toContainText("app");
    await expect(tabs(page).first().locator("..")).toHaveClass(/is-active/);
    await expect(backend.locator(".project-group-toggle")).toHaveAttribute("aria-expanded", "false");
    await backend.locator(".project-group-toggle").click();
    await expect(backend).toContainText("api");
    await tabs(page).last().click();
    await expect(page.locator(".hub-workspace")).toHaveAttribute("data-machine", order[1]!, { timeout: 30000 });
    await expect(page.locator(".project-rail-tab.is-active")).toContainText("app");
    await expect(tabs(page).last().locator("..")).toHaveClass(/is-active/);
    await expect(backend).toContainText("api");
    expect(await originalRail!.evaluate(el => el.isConnected)).toBe(true);
    expect(await originalBar!.evaluate(el => el.isConnected)).toBe(true);
    await page.setViewportSize({ width: 390, height: 812 });
    await page.getByRole("navigation", { name: "Mobile navigation" }).getByLabel("Files").click();
    await page.getByRole("button", { name: "Switch project or machine", exact: true }).click();
    await page.getByRole("button", { name: "Machines and more" }).click();
    await panel.getByRole("button", { name: "Manage projects", exact: true }).click();
    await expect(backend.locator(".project-rail-tab")).toHaveCount(2);
    await page.getByRole("button", { name: "dev2 · docs actions" }).click();
    await page.getByRole("menuitem", { name: "Add to favorites" }).click();
    await expect(backend.locator("strong svg")).toHaveCount(1);
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await page.getByRole("navigation", { name: "Mobile navigation" }).getByLabel("Files").click();
    await page.getByRole("button", { name: "Switch project or machine", exact: true }).click();
    await page.getByRole("button", { name: "Machines and more" }).click();
    await expect(panel.getByRole("heading", { name: "Backend" })).toBeVisible();
    await panel.getByRole("button", { name: "Recent sessions" }).click();
    await expect(panel.locator(".hub-conversation-row").first()).toBeVisible({ timeout: 30000 });
    await panel.locator(".hub-conversation-row").first().locator("button").first().click();
    await expect(page.getByText("Answer 39", { exact: true }).first()).toBeVisible({ timeout: 60000 });
    await expect(page.locator("iframe")).toHaveCount(0);
    expect([...origins]).toEqual([native.url]);
    // This suite reuses the two machines for the compatibility tests below.
    // Disconnect this temporary hub so only the next hub appears in Devices.
    const { machines: linked } = await native.api(request, "GET", "state");
    const workspace = page.locator(".hub-workspace");
    const active = await workspace.getAttribute("data-machine");
    await workspace.evaluate(el => el.setAttribute("data-unsaved", ""));
    for (const node of linked) {
      const result = await native.api<{ revoked: boolean }>(request, "DELETE", "machines/" + node.id);
      expect(result.revoked).toBe(true);
      if (node.id === active) {
        await expect(page.getByRole("button", { name: "Leave workspace" })).toBeVisible();
        await expect(workspace).toHaveAttribute("data-machine", active!);
        await workspace.evaluate(el => el.removeAttribute("data-unsaved"));
        await page.getByRole("button", { name: "Leave workspace" }).click();
        await expect(workspace).not.toHaveAttribute("data-machine", active!);
      }
    }
  } finally {
    try {
      if (fixture) await direct(page.request, "dev1", "PATCH", "project-groups", { action: "delete", id: fixture.id, revision: fixture.revision });
    } finally {
      await page.close().catch(() => {});
      await native.stop();
    }
  }
});

// Compatibility mode exercises the old cross-origin frame protocol.
test("two machines are connected with their links, and any project is one step away", async ({ page, browser }) => {
  test.setTimeout(240_000);
  await page.goto(hub.url);
  await page.getByLabel("Password").fill(HUB_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  const issuer = await page.context().newPage();
  const remote = await openSettings(issuer, "dev1", "Remote access");
  await remote.getByRole("button", { name: "Pair with QR code" }).click();
  const image = await remote.locator(".hub-pair svg").screenshot();
  await page.getByLabel("Machine QR image").setInputFiles({ name: "machine.png", mimeType: "image/png", buffer: image });
  await expect(page.getByLabel("Hub link")).toHaveValue(/#token=pair_/);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.getByLabel("Verification code")).toHaveText(/^\d{6}$/);
  await expect(remote.getByLabel("Verification code")).toHaveText((await page.getByLabel("Verification code").innerText()).trim());
  await expect(page.locator("iframe")).toHaveCount(0);
  await remote.getByRole("button", { name: "Approve pairing" }).click();
  await expect(remote.getByText("Hub authorized.")).toBeVisible();
  await issuer.close();
  await expect(machinePage(page, "dev1").locator(".project-rail-tab:not(.bot-section *)")).toHaveCount(3, { timeout: 60_000 });

  // The other one gives itself no password, and still needs a link.
  const link = await createLink(page.context(), "dev2");
  await page.getByRole("button", { name: "Machine: dev1" }).click();
  await page.getByRole("menuitem", { name: "Add machine…" }).click();
  await page.getByLabel("Hub link").fill(link);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(machinePage(page, "dev2").locator(".project-rail-tab:not(.bot-section *)")).toHaveCount(2, { timeout: 60_000 });
  // It worked once.
  await page.getByRole("button", { name: "Machine: dev2" }).click();
  await page.getByRole("menuitem", { name: "Add machine…" }).click();
  await page.getByLabel("Hub link").fill(link);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("already");
  await page.keyboard.press("Escape");

  for (const [name, labels] of Object.entries(PROJECTS) as [Name, readonly string[]][]) {
    await page.getByRole("button", { name: /^Machine: / }).click();
    await page.getByRole("menuitem", { name }).click();
    for (const label of labels) {
      const count = await tabs(page).count();
      await railMenu(machinePage(page, name), label, "Add to bottom bar");
      await expect(tabs(page)).toHaveCount(count + 1);
    }
  }
  expect(await tabs(page).evaluateAll((items) => items.map((item) => item.getAttribute("aria-label")!.split(".")[0]))).toEqual(TABS.map(({ name, label }) => `${name} · ${label}`));
  await page.close();

  // Another browser, in which dev2's page has never been open.
  const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
  const other = await context.newPage();
  await openHub(other);
  await tab(other, "dev1", "app").click();
  await shows(other, "dev1", "app");
  const id = await startShell(other.request, "dev2", "docs");
  await expect(tab(other, "dev2", "docs")).toHaveAttribute("aria-label", /Running/);
  await expect(tab(other, "dev2", "app")).toHaveAttribute("aria-label", /Idle/);
  await direct(other.request, "dev2", "POST", `terminals/${id}/input`, { data: "exit 3\n" });
  await expect(tab(other, "dev2", "docs")).toHaveAttribute("aria-label", /Failed/);
  await expect(other.locator('iframe[title="dev2"]')).toHaveCount(0);

  // Something to come back to on dev1.
  const dev1 = machinePage(other, "dev1");
  await dev1.getByText("Question 0").first().click();
  await expect(dev1.getByText("Answer 39")).toBeVisible();
  const composer = dev1.getByPlaceholder("Message… Type / for commands, @ for files");
  await composer.fill("half a sentence");
  const scroller = await dev1.getByText("Answer 39").evaluateHandle((element) => {
    let parent = element.parentElement!;
    while (parent.scrollHeight <= parent.clientHeight || !/auto|scroll/.test(getComputedStyle(parent).overflowY)) parent = parent.parentElement!;
    return parent;
  });
  await scroller.evaluate((element) => { element.scrollTop = 600; });
  await other.waitForTimeout(300);
  const position = await scroller.evaluate((element) => element.scrollTop);
  expect(position).toBeGreaterThan(300);
  await tab(other, "dev2", "app").click();
  await shows(other, "dev2", "app");
  const mark = (name: Name) => frameOf(other, name).then((frame) => frame.evaluate(() => { const page = window as Window & { marked?: boolean }; const before = page.marked; page.marked = true; return before; }));
  await mark("dev1");
  await mark("dev2");
  await tab(other, "dev1", "app").click();
  await shows(other, "dev1", "app");
  await expect(composer).toHaveValue("half a sentence");
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(position);

  // Every way from one project to another, by click and by shortcut.
  for (const how of ["click", "shortcut"] as const) {
    const go = async (index: number) => {
      if (how === "click") await tabs(other).nth(index).click(); else await other.keyboard.press(`Control+Alt+${index + 1}`);
      await shows(other, TABS[index].name, TABS[index].label);
    };
    for (const from of TABS.keys()) for (const to of TABS.keys()) if (from !== to) { await go(from); await go(to); }
  }
  // Still the same documents.
  expect([await mark("dev1"), await mark("dev2")]).toEqual([true, true]);
  await context.close();
});

test("terminal, files, Git and dialogs do what they do on the machine itself", async ({ page }) => {
  test.setTimeout(180_000);
  await openHub(page);
  await tab(page, "dev1", "app").click();
  await shows(page, "dev1", "app");
  const dev1 = machinePage(page, "dev1");

  await newTerminal(dev1, "app");
  await type(page, dev1, "echo sum-$((40 + 2)) > typed.txt; cat typed.txt; pwd");
  await expect(terminalText(dev1)).toContainText("sum-42");
  await expect.poll(() => existsSync(at("dev1", "app", "typed.txt")) && readFileSync(at("dev1", "app", "typed.txt"), "utf8")).toBe("sum-42\n");
  // Much at once, in order.
  await type(page, dev1, "clear; i=0; while [ $i -lt 20000 ]; do i=$((i + 1)); echo line $i; done; echo all-$((1 + 1))");
  await expect(terminalText(dev1)).toContainText(/line 19999\s*line 20000\s*all-2/, { timeout: 20_000 });

  // Files, larger than what is buffered on the way.
  const content = randomBytes(5 * 1024 * 1024 + 17);
  await dev1.getByRole("button", { name: "Show file panel" }).click();
  const chooser = page.waitForEvent("filechooser");
  await dev1.getByRole("button", { name: "Upload files" }).click();
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>A paragraph from Word</w:t></w:r></w:p></w:body></w:document>`);
  await (await chooser).setFiles([
    { name: "sample.bin", mimeType: "application/octet-stream", buffer: content },
    { name: "letter.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: await zip.generateAsync({ type: "nodebuffer" }) },
  ]);
  const file = (label: string) => dev1.locator(`[data-file-path="${at("dev1", "app", label)}"]`);
  await expect(file("sample.bin")).toBeVisible();
  expect(readFileSync(at("dev1", "app", "sample.bin")).equals(content)).toBe(true);
  await file("sample.bin").click();
  const download = page.waitForEvent("download");
  await dev1.locator('a[download="sample.bin"]').filter({ visible: true }).first().click();
  expect(readFileSync(await (await download).path()).equals(content)).toBe(true);
  await file("letter.docx").click();
  await expect(dev1.frameLocator('iframe[title="Preview letter.docx"]').getByText("A paragraph from Word")).toBeVisible();

  // Git, with a question the user first says no to.
  const { git, remoteHead } = repositories.dev1[0];
  writeFileSync(at("dev1", "app", "notes.txt"), "first\nsecond\n");
  const questions = answerDialogs(page, [false, true]);
  await dev1.getByRole("button", { name: "Open Git Review" }).last().click();
  await dev1.getByRole("button", { name: "Refresh", exact: true }).click();
  const change = (label: string) => dev1.locator("section div").filter({ has: dev1.getByTitle(`View diff: ${at("dev1", "app", label)}`) }).last();
  await change("notes.txt").getByTitle("Add this file to the next commit").click();
  await expect.poll(() => git("diff", "--cached", "--name-only")).toBe("notes.txt");
  await dev1.getByPlaceholder("Commit message (⌘/Ctrl+Enter)").fill("second");
  await dev1.getByRole("button", { name: "Commit", exact: true }).click();
  await expect.poll(() => git("log", "-1", "--format=%s")).toBe("second");
  const before = remoteHead();
  const push = dev1.getByRole("button", { name: "↑ Push" });
  await push.click();
  await expect.poll(() => questions).toEqual(["dev1 — Push main to origin/main?"]);
  await page.waitForTimeout(500);
  expect(remoteHead()).toBe(before);
  await push.click();
  await expect.poll(remoteHead).toBe(git("rev-parse", "HEAD"));
  expect(questions).toHaveLength(2);
  // Discarding too.
  await change("typed.txt").getByTitle("Discard this file's changes (saved as a Git stash)").click();
  await expect.poll(() => existsSync(at("dev1", "app", "typed.txt"))).toBe(false);
  expect(questions[2]).toMatch(/^dev1 — Discard this file\?/);
});

test("one machine's page gets nothing from the other's port", async ({ page }) => {
  await openHub(page);
  const id = await startShell(page.request, "dev2", "docs");
  for (const name of ["dev2", "dev1"] as const) {
    await tab(page, name, "app").click();
    await shows(page, name, "app");
  }
  const { machines: known } = await hub.api(page.request, "GET", "state");
  const host = `127.0.0.1:${known.find(({ name }) => name === "dev2")!.port}`;
  const stream = `ws://${host}/api/terminals/${id}/stream`;
  const connect = async (name: Name) => (await frameOf(page, name)).evaluate((url) => new Promise<string>((done) => {
    const socket = new WebSocket(url);
    socket.onopen = () => { socket.close(); done("open"); };
    socket.onerror = () => done("refused");
  }), stream);
  expect(await connect("dev1")).toBe("refused");
  // The address is right: dev2's own page may.
  expect(await connect("dev2")).toBe("open");

  const terminals = async () => (await direct<{ terminals: unknown[] }>(page.request, "dev2", "GET", `terminals?${new URLSearchParams({ cwd: at("dev2", "docs") })}`)).terminals.length;
  const count = await terminals();
  const outcome = await (await frameOf(page, "dev1")).evaluate(async ({ host, cwd }) => {
    const body = JSON.stringify({ provider: "shell", cwd });
    const read = await fetch(`http://${host}/api/home`, { credentials: "include" }).then((answer) => `read ${answer.status}`, () => "failed");
    // What a page may send without asking first.
    await fetch(`http://${host}/api/terminals`, { method: "POST", mode: "no-cors", credentials: "include", body }).catch(() => {});
    return read;
  }, { host, cwd: at("dev2", "docs") });
  expect(outcome).toBe("failed");
  // WebKit reports the refused request as an error of the page.
  problems.splice(0, Infinity, ...problems.filter((problem) => !/access control checks/.test(problem)));
  expect(await terminals()).toBe(count);
  // What the port answers to such requests, with the user's sign-in.
  const origin = `http://127.0.0.1:${known.find(({ name }) => name === "dev1")!.port}`;
  for (const [method, headers] of [["POST", { Origin: origin }], ["GET", { Origin: origin }], ["GET", { "Sec-Fetch-Site": "same-site", "Sec-Fetch-Mode": "no-cors" }]] as const) {
    expect((await page.request.fetch(`http://${host}/api/terminals`, { method, headers })).status()).toBe(403);
  }
});

test("a machine that restarts comes back by itself, and the other one works on", async ({ page }) => {
  test.setTimeout(120_000);
  await openHub(page);
  await tab(page, "dev1", "api").click();
  await shows(page, "dev1", "api");
  const dev1 = machinePage(page, "dev1");
  await newTerminal(dev1, "api");
  await tab(page, "dev2", "app").click();
  await shows(page, "dev2", "app");
  await machinePage(page, "dev2").getByPlaceholder("Message… Type / for commands, @ for files").fill("not sent yet");

  await machines.dev2.stop();
  await expect(card(page)).toContainText(/dev2[\s\S]*Check that it is on and pi-web is running there/);
  for (const label of PROJECTS.dev2) await expect(tab(page, "dev2", label)).toHaveAttribute("aria-label", /Offline: The /);
  await expect(tab(page, "dev1", "api")).not.toHaveAttribute("aria-label", /Offline/);
  await tab(page, "dev1", "api").click();
  await shows(page, "dev1", "api");
  await type(page, dev1, "echo still-$((3 + 4))");
  await expect(terminalText(dev1)).toContainText("still-7");
  await tab(page, "dev2", "app").click();
  await expect(card(page)).toBeVisible();

  await machines.dev2.start();
  await expect(card(page)).toHaveCount(0, { timeout: 45_000 });
  await shows(page, "dev2", "app");
  await expect(machinePage(page, "dev2").getByPlaceholder("Message… Type / for commands, @ for files")).toHaveValue("not sent yet");
  await expect(tab(page, "dev2", "docs")).not.toHaveAttribute("aria-label", /Offline/);
  await newTerminal(machinePage(page, "dev2"), "app");
  await type(page, machinePage(page, "dev2"), "echo back-$((4 + 4))");
  await expect(terminalText(machinePage(page, "dev2"))).toContainText("back-8");
});

test("after a cut in the network a page goes on where it was", async ({ page }) => {
  test.setTimeout(120_000);
  await openHub(page);
  await tab(page, "dev2", "docs").click();
  await shows(page, "dev2", "docs");
  const dev2 = machinePage(page, "dev2");
  await dev2.getByRole("button", { name: "Show file panel" }).click();
  await dev2.locator(`[data-file-path="${at("dev2", "docs", "notes.txt")}"]`).click();
  await expect(dev2.getByTitle("Live sync active")).toBeVisible();
  await newTerminal(dev2, "docs");
  await type(page, dev2, "i=0; while [ $i -lt 1000 ]; do i=$((i + 1)); echo tick-$i; sleep 0.1; done");
  await expect(terminalText(dev2)).toContainText("tick-5");
  const mark = async () => (await frameOf(page, "dev2")).evaluate(() => { const page = window as Window & { marked?: boolean }; const before = page.marked; page.marked = true; return before; });
  await mark();

  await relay.cut();
  await expect(card(page)).toContainText("Check that it is on and pi-web is running there");
  await page.waitForTimeout(6_000);
  await relay.join();
  await expect(card(page)).toHaveCount(0, { timeout: 45_000 });
  // The shell has gone on meanwhile, and the user does nothing.
  await expect(terminalStatus(dev2)).toHaveText("Running", { timeout: 20_000 });
  const last = async () => Math.max(0, ...[...(await terminalText(dev2).innerText()).matchAll(/tick-(\d+)/g)].map(([, tick]) => Number(tick)));
  await expect.poll(last).toBeGreaterThan(60);
  await expect(dev2.getByTitle("Live sync active")).toBeVisible({ timeout: 10_000 });
  writeFileSync(at("dev2", "docs", "notes.txt"), "changed meanwhile\n");
  await expect(dev2.getByText("changed meanwhile")).toBeVisible();
  expect(await mark()).toBe(true);
});

test("a day later the machines are still connected; only the user signs in again", async ({ page }) => {
  test.setTimeout(120_000);
  await openHub(page);
  await tab(page, "dev1", "site").click();
  await shows(page, "dev1", "site");
  const dev1 = machinePage(page, "dev1");
  await newTerminal(dev1, "site");
  await signIn(page.request, "dev1");
  await direct(page.request, "dev1", "GET", "home");

  // First only the machine's clock: the hub learns from its answer that its session is over.
  await machines.dev1.dayLater();
  // An ordinary sign-in from before is over, so the clock did move.
  await expect(direct(page.request, "dev1", "GET", "home")).rejects.toThrow("401");
  await tab(page, "dev1", "api").click();
  await shows(page, "dev1", "api");
  await tab(page, "dev1", "site").click();
  await shows(page, "dev1", "site");
  await dev1.getByRole("button", { name: "Show file panel" }).click();
  await expect(dev1.locator(`[data-file-path="${at("dev1", "site", "notes.txt")}"]`)).toBeVisible();
  await newTerminal(dev1, "site");
  await type(page, dev1, "echo day-$((1 + 1))");
  await expect(terminalText(dev1)).toContainText("day-2");
  // Longer than the machine takes to notice that the session of the hub's status stream is over.
  await page.waitForTimeout(32_000);
  await expect(tab(page, "dev1", "site")).not.toHaveAttribute("aria-label", /Offline|Connecting/);
  await expect(page.getByRole("alertdialog", { name: "Signed out" })).toHaveCount(0);

  // Then the hub's: its own sign-in has ended, the machines' access has not.
  await hub.dayLater();
  await expect(page.getByRole("alertdialog", { name: "Signed out" }).first()).toBeVisible({ timeout: 45_000 });
  await openHub(page);
  for (const [name, label] of [["dev1", "site"], ["dev2", "docs"]] as const) {
    await tab(page, name, label).click();
    await shows(page, name, label);
    await newTerminal(machinePage(page, name), label);
    await type(page, machinePage(page, name), "echo next-$((2 + 1))");
    await expect(terminalText(machinePage(page, name))).toContainText("next-3");
  }
});

test("on a phone, the panel leads to any project of any machine", async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext(devices["Pixel 7"]);
  const page = await context.newPage();
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await hub.signIn(page.request);
  await page.goto(`${hub.url}/hub`);
  const visible = page.locator("iframe").filter({ visible: true });
  const button = (name: string): Locator => page.frameLocator(`iframe[title="${name}"]`).getByRole("button", { name: "Switch project" });
  const panel = page.getByRole("dialog", { name: "Projects and machines" });
  for (const { name, label } of [...TABS, TABS[0]]) {
    const shown = await visible.getAttribute("title");
    await button(shown!).tap();
    await panel.getByRole("button", { name: new RegExp(`^${name} · ${label}\\.`) }).tap();
    await expect(panel).toHaveCount(0);
    await expect(visible).toHaveAttribute("title", name);
    await expect(button(name)).toContainText(label);
    await expect(button(name).locator(".project-mobile-machine")).toHaveText(name);
  }
  await button("dev1").tap();
  await panel.getByRole("button", { name: /^dev2 · docs/ }).tap();
  await expect(button("dev2")).toContainText("docs");
  await button("dev2").tap();
  await panel.getByRole("button", { name: "Recent sessions" }).tap();
  await panel.getByRole("searchbox").fill("Question 0");
  await panel.getByRole("button", { name: /Question 0.*dev1/ }).tap({ timeout: 30000 });
  await expect(machinePage(page, "dev1").getByText("Answer 39")).toBeVisible();
  await context.close();
});

test("removing the hub on a machine ends its terminals and streams at once, until it is connected again", async ({ page }) => {
  test.setTimeout(120_000);
  await openHub(page);
  const closed: Record<string, number> = {};
  page.on("websocket", (socket) => { if (socket.url().includes("/api/terminals/")) socket.on("close", () => { closed.terminal ??= Date.now(); }); });
  page.on("requestfailed", (request) => { if (request.url().includes("/api/agent/running/events")) closed.stream ??= Date.now(); });
  page.on("requestfinished", (request) => { if (request.url().includes("/api/agent/running/events")) closed.stream ??= Date.now(); });
  await tab(page, "dev1", "app").click();
  await shows(page, "dev1", "app");
  const dev1 = machinePage(page, "dev1");
  await newTerminal(dev1, "app");
  await type(page, dev1, "while :; do date; sleep 0.2; done");
  await page.waitForTimeout(500);

  const own = await page.context().newPage();
  const devicesPage = await openSettings(own, "dev1", "Devices");
  await expect(devicesPage.getByText(/^Hub: /)).toBeVisible();
  delete closed.terminal;
  delete closed.stream;
  const at0 = Date.now();
  await devicesPage.getByRole("button", { name: /^Disconnect / }).click();
  await expect.poll(() => Object.keys(closed).sort(), { timeout: 5_000 }).toEqual(["stream", "terminal"]);
  test.info().annotations.push({ type: "closed after", description: `terminal ${closed.terminal - at0} ms, stream ${closed.stream - at0} ms` });
  expect(closed.terminal - at0).toBeLessThan(2_000);
  expect(closed.stream - at0).toBeLessThan(2_000);
  await expect(devicesPage.getByText(/^Hub: /)).toHaveCount(0);
  await expect(card(page)).toContainText("no longer accepts this hub");
  await expect(tab(page, "dev1", "app")).toHaveAttribute("aria-label", /Offline: The machine no longer accepts this hub/);
  await tab(page, "dev2", "docs").click();
  await shows(page, "dev2", "docs");

  await tab(page, "dev1", "app").click();
  await card(page).getByRole("button", { name: "Connect again…" }).click();
  const dialog = page.getByRole("dialog", { name: "Connect dev1 again" });
  await dialog.getByLabel("Hub link").fill(await createLink(page.context(), "dev1"));
  await dialog.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(card(page)).toHaveCount(0);
  await shows(page, "dev1", "app");
  await expect(tabs(page)).toHaveCount(TABS.length);
  // The shell itself went on.
  await expect(terminalStatus(dev1)).toHaveText("Running", { timeout: 40_000 });
});
