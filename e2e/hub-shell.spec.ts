import { createRequire } from "node:module";
import { createServer } from "node:net";
import { expect, type Page, type Route, test as base } from "@playwright/test";
import { answerAppDialogs } from "./support/dialogs";
import { frameOf, project, createHub, startMachine, type FakeMachine, type FakePage } from "./support/hub";

const test = base.extend({ context: async ({ context }, run) => { await answerAppDialogs(context); await run(context); } });

const { createCertificate } = createRequire(__filename)("../server/hub/fixtures/fake-machine.cjs") as { createCertificate(): { fingerprint: string } };

const hubPort = Number(process.env.PI_WEB_E2E_PORT ?? "30142") + 200;
const machinePort = hubPort + 10;

type FakeWindow = Window & { fake: FakePage };
type Dev = "dev1" | "dev2" | "dev3" | "dev4";

const PROJECTS: Record<Dev, { projectRoot: string; cwd: string; label: string }[]> = {
  // The first project of both has the same path.
  dev1: [entry("/srv/app", "app"), entry("/srv/api", "api"), entry("/srv/site", "site")],
  dev2: [entry("/srv/app", "app"), entry("/srv/docs", "docs")],
  dev3: [entry("/srv/three", "three")],
  dev4: [entry("/srv/four", "four")],
};
const NAMES = Object.keys(PROJECTS) as Dev[];
function entry(projectRoot: string, label: string) { return { projectRoot, cwd: projectRoot, label }; }

let hub: ReturnType<typeof createHub>;
const machines = {} as Record<Dev, FakeMachine>;

test.skip(({ isMobile }) => isMobile, "The bottom bar is hidden on phones");

test.beforeAll(async ({ isMobile }) => {
  test.skip(isMobile, "The bottom bar is hidden on phones");
  test.setTimeout(180_000);
  for (const name of NAMES) machines[name] = await startMachine({ dark: name === "dev2", first: PROJECTS[name][0] });
  hub = createHub(hubPort, machinePort, NAMES.map((name) => ({ name, address: machines[name].address })));
  await hub.start();
});
test.afterAll(async () => {
  await hub?.stop();
  await Promise.all(Object.values(machines).map((machine) => machine.close()));
});

/** Every test starts with five tabs, three of dev1 and two of dev2, and all machines online. */
test.beforeEach(async ({ page }) => {
  // The first page is compiled when it is asked for.
  test.setTimeout(90_000);
  await hub.signIn(page.request);
  for (const name of NAMES) machines[name].setSummary({ projects: PROJECTS[name].map(({ projectRoot, label }) => project(projectRoot, label)), other: { working: 0, approval: 0 } });
  for (const { key } of (await hub.api(page.request, "GET", "state")).bar) await hub.api(page.request, "POST", "bar", { action: "remove", key });
  for (const machineId of ["dev1", "dev2"] as const) for (const item of PROJECTS[machineId]) await hub.api(page.request, "POST", "bar", { action: "add", machineId, ...item });
  await expect.poll(async () => (await hub.api(page.request, "GET", "state")).machines.map(({ connection }) => connection)).toEqual(["online", "online", "online", "online"]);
});

const tabs = (page: Page) => page.getByRole("navigation", { name: "Pinned projects" }).locator(".project-bottom-select");
const active = (page: Page) => page.locator(".project-bottom-tab.is-active .project-bottom-select");
const texts = (page: Page) => tabs(page).evaluateAll((items) => items.map((item) => [".project-bottom-prefix", ".project-bottom-label"].map((part) => item.querySelector(part)?.textContent).join(" · ")));
const menuButton = (page: Page) => page.getByRole("button", { name: /^Machine: / });
const card = (page: Page) => page.locator(".hub-card").filter({ visible: true });

/** Opens the hub on dev1's first project and collects what must not happen. */
async function open(page: Page) {
  const problems: string[] = [];
  page.on("console", (message) => { if (/same key|hydrat|Maximum update/i.test(message.text())) problems.push(message.text()); });
  page.on("pageerror", (error) => problems.push(String(error)));
  await page.goto(`${hub.url}/hub`);
  await expect(tabs(page)).toHaveCount(5);
  await shows(page, "dev1", "app");
  return problems;
}

/** The one frame on screen is this machine's, with this project open, and its tab is highlighted. */
async function shows(page: Page, name: string, label: string) {
  await expect(page.locator(`iframe[title="${name}"]`)).toBeVisible();
  await expect(page.locator("iframe").filter({ visible: true })).toHaveCount(1);
  await expect(page.frameLocator(`iframe[title="${name}"]`).locator("#project")).toHaveText(label);
  await expect(active(page)).toHaveAttribute("aria-label", new RegExp(`^${name} · ${label}\\.`));
}
const inPage = async <T>(page: Page, name: string, run: (fake: FakePage) => T): Promise<T> =>
  (await (await frameOf(page, name)).evaluateHandle(() => (window as unknown as FakeWindow).fake)).evaluate(run) as Promise<T>;
const received = async (page: Page, name: string, type: string) => (await inPage(page, name, (fake) => fake.received)).filter((message) => message.type === type);

test("goes straight to any project of any machine and leaves the pages as they were", async ({ page }) => {
  machines.dev2.setSummary({ projects: [project("/srv/app", "app"), project("/srv/docs", "docs", { state: "approval", approval: 2 })] });
  const problems = await open(page);
  expect(await texts(page)).toEqual(["dev1 · app", "dev1 · api", "dev1 · site", "dev2 · app", "dev2 · docs"]);
  // dev2's page has never been open.
  await expect(page.locator('iframe[title="dev2"]')).toHaveCount(0);
  await expect(tabs(page).nth(4).locator(".project-bottom-waiting")).toHaveText("2");
  await expect(tabs(page).nth(4).locator(".project-bottom-dot")).toHaveCount(0);
  await expect(tabs(page).nth(4)).toHaveAttribute("aria-label", /Waiting for approval.*Ctrl\+Alt\+5.*2 waiting for you/);

  await page.frameLocator('iframe[title="dev1"]').getByLabel("Draft").fill("half a sentence");
  await tabs(page).nth(4).click();
  await shows(page, "dev2", "docs");
  // It is the page that has the focus now, so what it shows counts as seen.
  await expect.poll(() => inPage(page, "dev2", () => document.hasFocus())).toBe(true);
  // From inside a page, to another machine and back.
  await page.keyboard.press("Control+Alt+2");
  await shows(page, "dev1", "api");
  await expect.poll(() => inPage(page, "dev1", () => document.hasFocus())).toBe(true);
  await page.keyboard.press("Control+Alt+5");
  await shows(page, "dev2", "docs");
  // It was still open there: asking again would have reloaded its chat.
  expect(await received(page, "dev2", "open-project")).toHaveLength(1);
  await page.keyboard.press("Control+Alt+4");
  await shows(page, "dev2", "app");
  // From the shell itself. Outside the frames, a click on the bar's edge.
  await page.locator(".hub-bar").click({ position: { x: 2, y: 2 } });
  await page.keyboard.press("Control+Alt+1");
  await shows(page, "dev1", "app");

  // The first document, with all it held.
  await expect(page.frameLocator('iframe[title="dev1"]').getByLabel("Draft")).toHaveValue("half a sentence");
  expect(await received(page, "dev1", "init")).toHaveLength(1);
  const visibility = await received(page, "dev1", "visibility");
  expect(visibility.map(({ visible }) => visible)).toEqual([false, true, false, true]);
  expect((await inPage(page, "dev2", (fake) => fake.received)).at(-1)).toMatchObject({ type: "visibility", visible: false });
  expect(problems).toEqual([]);
});

test("the last of several quick clicks wins, whatever arrives late", async ({ page }) => {
  await open(page);
  await tabs(page).nth(3).click();
  await shows(page, "dev2", "app");
  await tabs(page).nth(0).click();
  await shows(page, "dev1", "app");
  for (const name of ["dev1", "dev2"]) await inPage(page, name, (fake) => { fake.hold = true; });

  // Another machine, then back.
  await tabs(page).nth(4).click();
  await expect(active(page)).toHaveAttribute("aria-label", /^dev2 · docs/);
  await tabs(page).nth(0).click();
  await expect(active(page)).toHaveAttribute("aria-label", /^dev1 · app/);
  await inPage(page, "dev2", (fake) => fake.release());
  await page.waitForTimeout(200);
  await shows(page, "dev1", "app");

  // The same machine, where the first request may already have opened the other project.
  await tabs(page).nth(1).click();
  await tabs(page).nth(0).click();
  await expect(active(page)).toHaveAttribute("aria-label", /^dev1 · app/);
  await inPage(page, "dev1", (fake) => fake.release());
  await shows(page, "dev1", "app");
  await page.waitForTimeout(200);
  await shows(page, "dev1", "app");
});

test("a project that cannot be opened gives the highlight back and says why", async ({ page }) => {
  await open(page);
  await inPage(page, "dev1", (fake) => { fake.refuse = { "/srv/api": "Directory does not exist: /srv/api", "/srv/site": "cancelled" }; fake.hold = true; });
  await tabs(page).nth(1).click();
  await expect(active(page)).toHaveAttribute("aria-label", /^dev1 · api/);
  await inPage(page, "dev1", (fake) => fake.release());
  await expect(page.getByRole("alert").filter({ hasText: "dev1: Directory does not exist: /srv/api" })).toBeVisible();
  await shows(page, "dev1", "app");
  // The user has said no to a question of the page: nothing to add.
  await tabs(page).nth(2).click();
  await expect.poll(async () => (await received(page, "dev1", "open-project")).length).toBe(2);
  await shows(page, "dev1", "app");
  await expect(page.locator(".hub-notice")).toHaveCount(0);
});

test("an offline machine says why, keeps its page, and the others work on", async ({ page }) => {
  await open(page);
  await tabs(page).nth(3).click();
  await shows(page, "dev2", "app");
  await page.frameLocator('iframe[title="dev2"]').getByLabel("Draft").fill("not sent yet");
  const { port } = machines.dev2;
  await machines.dev2.close();
  await expect(card(page)).toContainText(/dev2[\s\S]*(cannot be reached|was lost)/);
  await expect(tabs(page).nth(3)).toHaveAttribute("aria-label", /^dev2 · app\. Offline: The /);
  await expect(tabs(page).nth(4)).toHaveAttribute("title", /\/srv\/docs\nOffline: /);
  await expect(tabs(page).nth(0)).toHaveAttribute("aria-label", /^dev1 · app\. Idle/);

  // Something that takes its time to fail: the hub reports each retry as connecting. The reason stays.
  const hanging = createServer((socket) => { socket.on("error", () => {}); setTimeout(() => socket.destroy(), 400); });
  await new Promise<void>((done) => { hanging.listen(port, "127.0.0.1", done); });
  await page.evaluate(() => {
    const seen = (window as unknown as { seen: Set<string> }).seen = new Set<string>();
    const look = () => { seen.add(document.querySelectorAll(".project-bottom-select")[3].getAttribute("aria-label")!.split(":")[0]); seen.add(String(document.querySelector(".hub-card") !== null)); };
    new MutationObserver(look).observe(document.querySelector("main")!, { subtree: true, childList: true, attributes: true, characterData: true });
    look();
  });
  await card(page).getByRole("button", { name: "Try again" }).click();
  await page.waitForTimeout(2500);
  expect(await page.evaluate(() => [...(window as unknown as { seen: Set<string> }).seen])).toEqual(["dev2 · app. Offline", "true"]);
  await new Promise((done) => { hanging.close(done); });

  await card(page).getByRole("button", { name: "Close" }).click();
  await shows(page, "dev1", "app");
  await tabs(page).nth(3).click();
  await expect(page.getByRole("button", { name: "Details" })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Details" }).click();
  await expect(card(page)).toBeVisible();

  // Still clickable, and the other machine is not affected.
  await tabs(page).nth(1).click();
  await shows(page, "dev1", "api");
  await tabs(page).nth(3).click();
  await expect(card(page)).toBeVisible();

  machines.dev2 = await startMachine({ port, dark: true, first: PROJECTS.dev2[0] });
  machines.dev2.setSummary({ projects: PROJECTS.dev2.map(({ projectRoot, label }) => project(projectRoot, label)) });
  await card(page).getByRole("button", { name: "Try again" }).click();
  await expect(card(page)).toHaveCount(0);
  await shows(page, "dev2", "app");
  await expect(page.frameLocator('iframe[title="dev2"]').getByLabel("Draft")).toHaveValue("not sent yet");
  expect(machines.dev2.accepted("GET", "/")).toBe(0);
  await expect(tabs(page).nth(3)).toHaveAttribute("aria-label", /^dev2 · app\. Idle/);
});

test("a project chosen while its machine is offline opens once the machine is back", async ({ page }) => {
  await open(page);
  await tabs(page).nth(3).click();
  await shows(page, "dev2", "app");
  await page.frameLocator('iframe[title="dev2"]').getByLabel("Draft").fill("not sent yet");
  const { port } = machines.dev2;
  const restart = async () => {
    machines.dev2 = await startMachine({ port, dark: true, first: PROJECTS.dev2[0] });
    machines.dev2.setSummary({ projects: PROJECTS.dev2.map(({ projectRoot, label }) => project(projectRoot, label)) });
  };
  await machines.dev2.close();
  await expect(card(page)).toBeVisible();
  // As pi-web would: it cannot reach its machine.
  await inPage(page, "dev2", (fake) => { fake.refuse = { "/srv/docs": "The project could not be opened." }; });
  await tabs(page).nth(4).click();
  await page.waitForTimeout(300);
  await expect(active(page)).toHaveAttribute("aria-label", /^dev2 · docs/);
  await expect(page.locator(".hub-notice")).toHaveCount(0);
  // Only from when the page was new.
  const asked = async () => (await received(page, "dev2", "open-project")).map(({ projectRoot }) => projectRoot);
  expect(await asked()).toEqual(["/srv/app"]);
  await inPage(page, "dev2", (fake) => { fake.refuse = {}; });
  await restart();
  await shows(page, "dev2", "docs");
  await expect(page.frameLocator('iframe[title="dev2"]').getByLabel("Draft")).toHaveValue("not sent yet");
  expect(await asked()).toEqual(["/srv/app", "/srv/docs"]);

  // Another tab replaces it. This one is open already, so there is nothing to ask.
  await machines.dev2.close();
  await expect(card(page)).toBeVisible();
  await tabs(page).nth(3).click();
  await tabs(page).nth(4).click();
  await restart();
  await expect(card(page)).toHaveCount(0);
  await page.waitForTimeout(300);
  await shows(page, "dev2", "docs");
  expect(await asked()).toHaveLength(2);
});

test("a machine that was offline from the start opens the project by itself once it is back", async ({ page }) => {
  const { port } = machines.dev2;
  await machines.dev2.close();
  await open(page);
  await expect(tabs(page).nth(4)).toHaveAttribute("aria-label", /Offline/);
  await tabs(page).nth(4).click();
  await expect(card(page)).toContainText("dev2");
  await expect(active(page)).toHaveAttribute("aria-label", /^dev2 · docs/);
  await expect(page.locator('iframe[title="dev2"]')).toHaveCount(0);
  machines.dev2 = await startMachine({ port, dark: true, first: PROJECTS.dev2[0] });
  // Without a click: the hub tries by itself.
  await shows(page, "dev2", "docs");
  await expect.poll(() => inPage(page, "dev2", () => document.hasFocus())).toBe(true);
});

test("a machine that is back does not start a page over that is still loading, but does after an error page", async ({ page }) => {
  let send = () => {};
  let isHeld = true;
  const held = new Promise<void>((resolve) => { send = resolve; });
  const { port } = machines.dev2;
  await machines.dev2.close();
  const dev2 = machines.dev2 = await startMachine({ port, dark: true, first: PROJECTS.dev2[0], beforePage: async () => { if (isHeld) await held; } });
  dev2.setSummary({ projects: PROJECTS.dev2.map(({ projectRoot, label }) => project(projectRoot, label)) });
  const pageRequests = () => dev2.accepted("GET", "/");
  // Only the hub's own connection is lost, as when a busy machine is slow to answer.
  const loseStatus = async () => {
    dev2.sessionAnswer = (_req, res) => { res.writeHead(503).end(); };
    dev2.refuseSessions = true;
    dev2.endStatusStreams();
    await expect(tabs(page).nth(3)).toHaveAttribute("aria-label", /Offline/);
  };
  const restoreStatus = async () => {
    dev2.sessionAnswer = null;
    dev2.refuseSessions = false;
    // The hub's own next try may be 30 seconds away.
    await hub.api(page.request, "POST", "machines/dev2/retry");
    await expect(tabs(page).nth(3)).not.toHaveAttribute("aria-label", /Offline|Connecting/);
  };
  await open(page);
  await restoreStatus();
  await tabs(page).nth(3).click();
  await expect.poll(pageRequests).toBe(1);
  for (let time = 0; time < 2; time++) {
    await loseStatus();
    await restoreStatus();
    await page.waitForTimeout(300);
    expect(pageRequests()).toBe(1);
  }

  // Now the page itself fails too, before the status is back.
  await loseStatus();
  dev2.dropConnections();
  isHeld = false;
  await page.waitForTimeout(300);
  await restoreStatus();
  await shows(page, "dev2", "app");
  expect(pageRequests()).toBe(2);
  send();
});

test("order, additions and removals are shared by all browsers and survive a reload", async ({ page, browser }) => {
  await open(page);
  const otherContext = await browser.newContext();
  const other = await otherContext.newPage();
  await hub.signIn(other.request);
  await other.goto(`${hub.url}/hub`);
  await expect(tabs(other)).toHaveCount(5);

  const tab = page.locator(".project-bottom-tab");
  await tab.nth(4).dragTo(tab.nth(0), { targetPosition: { x: 4, y: 10 } });
  const order = ["dev2 · docs", "dev1 · app", "dev1 · api", "dev1 · site", "dev2 · app"];
  await expect.poll(() => texts(page)).toEqual(order);
  await expect.poll(() => texts(other)).toEqual(order);
  await expect.poll(() => inPage(page, "dev1", () => document.hasFocus())).toBe(true);
  await page.reload();
  await expect.poll(() => texts(page)).toEqual(order);
  await shows(page, "dev1", "app");

  // Equal paths: only that machine's tab goes.
  await page.getByRole("navigation", { name: "Pinned projects" }).getByRole("button", { name: /^dev2 · app\./ }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove from bottom bar" }).click();
  await expect.poll(() => texts(page)).toEqual(order.slice(0, 4));
  // The rail's menu in a machine's page adds and removes.
  const toggle = () => inPage(page, "dev1", (fake) => fake.post({ type: "toggle-bar", projectRoot: "/srv/app", cwd: "/srv/app", label: "app" }));
  await toggle();
  await expect.poll(() => texts(page)).toEqual(["dev2 · docs", "dev1 · api", "dev1 · site"]);
  await expect.poll(async () => (await received(page, "dev1", "bar")).at(-1)).toMatchObject({ barProjects: ["/srv/api", "/srv/site"], barFull: false });
  await expect(active(page)).toHaveCount(0);
  await toggle();
  await expect.poll(() => texts(page)).toEqual(["dev2 · docs", "dev1 · api", "dev1 · site", "dev1 · app"]);
  await expect.poll(() => texts(other)).toEqual(["dev2 · docs", "dev1 · api", "dev1 · site", "dev1 · app"]);
  await page.getByRole("button", { name: "Remove dev2 · docs from bottom bar" }).click({ force: true });
  await expect.poll(() => texts(other)).toEqual(["dev1 · api", "dev1 · site", "dev1 · app"]);
  await otherContext.close();
});

test("the machine menu shows all machines, and they can be renamed, ordered, tried again and removed", async ({ page }) => {
  machines.dev2.setSummary({ projects: [project("/srv/docs", "docs", { state: "working", working: 1 })], other: { working: 1, approval: 3 } });
  // A failure in a project that is not in the bar.
  machines.dev3.setSummary({ projects: [project("/srv/three", "three", { state: "failed", failed: 1 }), project("/srv/more", "more", { state: "working", working: 1 })] });
  machines.dev4.setSummary({ projects: [project("/srv/four", "four", { state: "completed" })] });
  await open(page);
  await tabs(page).nth(1).click();
  await shows(page, "dev1", "api");
  await expect(menuButton(page)).toHaveText("dev1");
  await menuButton(page).click();
  const menu = page.getByRole("menu", { name: "Machines" });
  await expect(menu.getByRole("menuitem")).toHaveCount(7);
  // Also what runs outside the bottom bar, in the words and colours of the activity center.
  const row = async (name: string, text: string, color: string) => {
    await expect(menu.getByRole("menuitem", { name: new RegExp(`^${name}`) })).toContainText(text);
    await expect(menu.getByRole("menuitem", { name: new RegExp(`^${name}`) }).locator(".project-bottom-dot")).toHaveAttribute("style", new RegExp(`background: var\\(--${color}\\)`));
  };
  await row("dev1", "Nothing running", "text-dim");
  await row("dev2", "3 waiting · 2 working", "status-approval");
  await row("dev3", "1 failed · 1 working", "status-failed");
  await row("dev4", "Recently completed", "status-completed");
  await expect(menu.getByRole("menuitem", { name: /^dev1/ })).toHaveAttribute("aria-current", "true");
  await expect(menu.getByRole("menuitem", { name: /^dev1/ })).toBeFocused();
  // Its own shortcuts are off while it is open, and Escape gives the focus back.
  await page.keyboard.press("Control+Alt+5");
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: /^dev2/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(menuButton(page)).toBeFocused();
  await menuButton(page).click();
  await menu.getByRole("menuitem", { name: /^dev2/ }).click();
  await shows(page, "dev2", "app");
  // Back to where it was left, without asking its page for anything.
  await menuButton(page).click();
  await menu.getByRole("menuitem", { name: /^dev1/ }).click();
  await shows(page, "dev1", "api");
  expect(await received(page, "dev1", "open-project")).toHaveLength(1);

  await menuButton(page).click();
  await menu.getByRole("menuitem", { name: "Manage machines…" }).click();
  const dialog = page.getByRole("dialog", { name: "Machines" });
  await dialog.getByLabel("Name of dev3").fill("studio");
  await dialog.getByLabel("Name of dev3").press("Enter");
  await expect(dialog.getByRole("listitem", { name: "studio" })).toBeVisible();
  await dialog.getByRole("button", { name: "Move studio up" }).click();
  await expect.poll(() => dialog.getByRole("listitem").evaluateAll((items) => items.map((item) => item.getAttribute("aria-label")))).toEqual(["dev1", "studio", "dev2", "dev4"]);
  // No page may load again because the machines have another order.
  expect(await received(page, "dev1", "init")).toHaveLength(1);
  await dialog.getByRole("listitem", { name: "dev4" }).getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  const questions: string[] = [];
  page.on("dialog", (question) => { questions.push(question.message()); void (questions.length === 1 ? question.dismiss() : question.accept()); });
  await hub.api(page.request, "POST", "bar", { action: "add", machineId: "dev4", ...PROJECTS.dev4[0] });
  await expect(tabs(page)).toHaveCount(6);
  const remove = dialog.getByRole("listitem", { name: "dev4" }).getByRole("button", { name: "Remove…" });
  await remove.click();
  await expect.poll(() => questions.length).toBe(1);
  await expect(tabs(page)).toHaveCount(6);
  // It cannot be told that the hub is gone.
  machines.dev4.route("/api/hub-link/grant", (_req, res) => { res.writeHead(500); res.end("{}"); });
  await remove.click();
  await expect(dialog.getByRole("listitem")).toHaveCount(3);
  await expect(tabs(page)).toHaveCount(5);
  expect(questions).toEqual(Array(2).fill("Remove dev4 from the hub? Its tabs in the bottom bar (1) are removed too."));
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.locator(".hub-notice")).toContainText("Settings → Devices");

  // As it was, for the other tests.
  await hub.api(page.request, "PATCH", "machines/dev3", { name: "dev3" });
  await hub.api(page.request, "POST", "machines/order", { id: "dev3", targetId: "dev2", position: "after" });
  await machines.dev4.close();
  machines.dev4 = await startMachine({ first: PROJECTS.dev4[0] });
  machines.dev4.links.add("again");
  await hub.api(page.request, "POST", "machines", { link: `${machines.dev4.address}/hub-link#token=again`, name: "dev4" });
});

test("a machine is added by its link, after its certificate was checked", async ({ page }) => {
  await open(page);
  const certificate = createCertificate();
  const machine = await startMachine({ certificate, first: entry("/srv/new", "new") });
  machine.links.add("one-time");
  machine.setSummary({ projects: [project("/srv/new", "new")] });
  await menuButton(page).click();
  await page.getByRole("menuitem", { name: "Add machine…" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a machine" });
  await dialog.getByLabel("Hub link").fill("https://example.com/");
  await dialog.getByRole("button", { name: "Connect" }).click();
  await expect(dialog.getByRole("alert")).toContainText("not a hub link");
  await dialog.getByLabel("Hub link").fill(` ${machine.address}/hub-link#token=one-time `);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await dialog.getByLabel("Name").fill("workshop");
  await dialog.getByRole("button", { name: "Connect" }).click();
  await expect(dialog.getByRole("alert")).toContainText(certificate.fingerprint);
  await expect(dialog.getByRole("alert")).toContainText("somebody may be intercepting");
  expect(machine.links.has("one-time")).toBe(true);
  await dialog.getByRole("button", { name: "Trust and connect" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(menuButton(page)).toHaveText("workshop");
  await expect(page.frameLocator('iframe[title="workshop"]').locator("#project")).toHaveText("new");
  await expect(active(page)).toHaveCount(0);

  // Another certificate: both are shown, and nothing works before it is accepted.
  const { machines: known } = await hub.api(page.request, "GET", "state");
  const { id } = known.find(({ name }) => name === "workshop")!;
  await machine.close();
  const renewed = createCertificate();
  const again = await startMachine({ certificate: renewed, port: machine.port, first: entry("/srv/new", "new") });
  await expect(card(page)).toContainText("certificate has changed", { timeout: 20_000 });
  await card(page).getByRole("button", { name: "Check certificate…" }).click();
  const check = page.getByRole("dialog", { name: "Certificate of workshop" });
  await expect(check).toContainText("somebody may be intercepting the connection");
  await expect(check).toContainText(certificate.fingerprint);
  await expect(check).toContainText(renewed.fingerprint);
  await check.getByRole("button", { name: "Accept new certificate" }).click();
  await expect(check).toHaveCount(0);
  await expect(card(page)).toHaveCount(0);

  // Its access was taken away: a new link for the same machine.
  again.revoke("grant-1");
  again.dropConnections();
  await expect(card(page)).toContainText("no longer accepts this hub");
  // The next link gives another grant than the first.
  again.issued.push({ grantId: "grant-1", secret: "secret-1" });
  again.links.add("second");
  await card(page).getByRole("button", { name: "Connect again…" }).click();
  const link = page.getByRole("dialog", { name: "Connect workshop again" });
  await link.getByLabel("Hub link").fill(`${again.address}/hub-link#token=second`);
  await link.getByRole("button", { name: "Connect" }).click();
  await expect(link).toHaveCount(0);
  await expect(card(page)).toHaveCount(0);
  await expect(menuButton(page)).toHaveText("workshop");

  // Removed elsewhere while it is on screen.
  await hub.api(page.request, "DELETE", `machines/${id}`);
  await shows(page, "dev1", "app");
  await again.close();
});

test("plain HTTP is a question, not an error", async ({ page }) => {
  await open(page);
  const sent: Record<string, unknown>[] = [];
  await page.route("**/api/hub/machines", (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill(sent.length === 1 ? { status: 409, json: { error: "This address uses plain HTTP.", code: "plain_http" } } : { status: 409, json: { error: "That machine is already in the hub.", code: "machine_exists" } });
  });
  await menuButton(page).click();
  await page.getByRole("menuitem", { name: "Add machine…" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a machine" });
  const link = "http://192.168.1.9:30141/hub-link#token=t";
  await dialog.getByLabel("Hub link").fill(link);
  await dialog.getByRole("button", { name: "Connect" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("This address uses plain HTTP.");
  await dialog.getByRole("button", { name: "Connect without encryption" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("That machine is already in the hub.");
  expect(sent).toEqual([{ link }, { link, acceptPlainHttp: true }]);
  // Another link is another address.
  await dialog.getByLabel("Hub link").fill(`${link}2`);
  await dialog.getByRole("button", { name: "Connect" }).click();
  await expect.poll(() => sent.at(-1)).toEqual({ link: `${link}2` });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("only the machine on screen can ask the user, and its name is shown", async ({ page }) => {
  await open(page);
  await tabs(page).nth(3).click();
  await shows(page, "dev2", "app");
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => { dialogs.push(`${dialog.type()} ${dialog.message()} [${dialog.defaultValue()}]`); void dialog.accept(dialog.type() === "prompt" ? "named" : undefined); });
  // The second question follows from the answer to the first.
  for (const name of ["dev1", "dev2"]) await inPage(page, name, (fake) => {
    addEventListener("message", (event) => { if (event.data.type === "confirm-result") fake.post({ type: "prompt", requestId: 8, message: "Stash message", value: "wip" }); }, { once: false });
    fake.post({ type: "confirm", requestId: 7, message: "Discard changes?" });
  });
  await expect.poll(() => received(page, "dev2", "prompt-result")).toMatchObject([{ requestId: 8, value: "named" }]);
  expect(await received(page, "dev2", "confirm-result")).toMatchObject([{ requestId: 7, ok: true }]);
  await expect.poll(() => received(page, "dev1", "prompt-result")).toMatchObject([{ requestId: 8, value: null }]);
  expect(await received(page, "dev1", "confirm-result")).toMatchObject([{ requestId: 7, ok: false }]);
  expect(dialogs).toEqual(["confirm dev2 — Discard changes? []", "prompt dev2 — Stash message [wip]"]);

  // Nor can a hidden page, or this window itself, move the user.
  await inPage(page, "dev1", (fake) => fake.post({ type: "shortcut", index: 0 }));
  await page.evaluate(() => window.postMessage({ source: "pi-web-hub", protocol: 1, type: "shortcut", index: 0 }, "*"));
  await page.waitForTimeout(200);
  await shows(page, "dev2", "app");

  // Nor another site the frame was led to.
  await page.route("http://elsewhere.test/", (route) => route.fulfill({ contentType: "text/html", body: `<p>Elsewhere</p><script>for (const message of [{ type: "shortcut", index: 0 }, { type: "confirm", requestId: 9, message: "Trust me?" }]) parent.postMessage({ source: "pi-web-hub", protocol: 1, ...message }, "*")</script>` }));
  await (await frameOf(page, "dev2")).evaluate(() => { location.href = "http://elsewhere.test/"; });
  await expect(page.frameLocator('iframe[title="dev2"]').getByText("Elsewhere")).toBeVisible();
  await page.waitForTimeout(200);
  await expect(active(page)).toHaveAttribute("aria-label", /^dev2 · app/);
  expect(dialogs).toHaveLength(2);
});

test("a page cannot pile up dialogs", async ({ page }) => {
  await open(page);
  let dialogs = 0;
  // Long enough for everything sent meanwhile to arrive.
  page.on("dialog", (dialog) => { dialogs += 1; setTimeout(() => void dialog.accept(), 300); });
  await inPage(page, "dev1", (fake) => { for (let requestId = 1; requestId <= 20; requestId++) fake.post({ type: "confirm", requestId, message: "Again?" }); });
  await expect.poll(async () => (await received(page, "dev1", "confirm-result")).length).toBe(20);
  // The rest is refused at once, while the first is still open.
  expect((await received(page, "dev1", "confirm-result")).map(({ ok }) => ok)).toEqual([...Array(19).fill(false), true]);
  expect(dialogs).toBe(1);
  // Afterwards it may ask again.
  await inPage(page, "dev1", (fake) => fake.post({ type: "confirm", requestId: 21, message: "Really?" }));
  await expect.poll(async () => (await received(page, "dev1", "confirm-result")).at(-1)).toMatchObject({ requestId: 21, ok: true });
  expect(dialogs).toBe(2);
});

test("a page that never started is dropped before one that works", async ({ page }) => {
  await open(page);
  machines.dev3.route("/", (_req, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end("<p>Not pi-web</p>"); });
  const kept = () => page.locator("iframe").evaluateAll((frames) => frames.map((frame) => (frame as HTMLIFrameElement).title).sort());
  for (const name of ["dev2", "dev3", "dev4"]) {
    await menuButton(page).click();
    await page.getByRole("menuitem", { name: new RegExp(`^${name}`) }).click();
    await expect(page.locator(`iframe[title="${name}"]`)).toBeVisible();
  }
  await page.waitForTimeout(1500);
  expect(await kept()).toEqual(["dev1", "dev2", "dev4"]);

  const { port } = machines.dev3;
  await machines.dev3.close();
  machines.dev3 = await startMachine({ port, first: PROJECTS.dev3[0] });
});

test("keeps three machines' pages, and never drops the one on screen or unsaved work", async ({ page }) => {
  await open(page);
  const kept = () => page.locator("iframe").evaluateAll((frames) => frames.map((frame) => (frame as HTMLIFrameElement).title).sort());
  const go = async (name: string, label: string) => {
    await menuButton(page).click();
    await page.getByRole("menuitem", { name: new RegExp(`^${name}`) }).click();
    await expect(page.frameLocator(`iframe[title="${name}"]`).locator("#project")).toHaveText(label);
  };
  await go("dev2", "app");
  await go("dev3", "three");
  await inPage(page, "dev1", (fake) => { fake.dirty = true; });
  await inPage(page, "dev3", (fake) => { fake.silent = true; });
  expect(await kept()).toEqual(["dev1", "dev2", "dev3"]);
  // dev1 was used least recently, but has unsaved work.
  await go("dev4", "four");
  await expect.poll(kept).toEqual(["dev1", "dev3", "dev4"]);
  // dev3 does not answer, dev1 has changes: all stay.
  await go("dev2", "app");
  await page.waitForTimeout(1500);
  await expect.poll(kept).toEqual(["dev1", "dev2", "dev3"]);

  // A click on a page while it is being asked about.
  await inPage(page, "dev1", (fake) => { fake.dirty = false; });
  await go("dev4", "four");
  await go("dev1", "app");
  await page.waitForTimeout(1500);
  await shows(page, "dev1", "app");
  expect(await received(page, "dev1", "init")).toHaveLength(1);
  expect(await kept()).toEqual(["dev1", "dev3", "dev4"]);
});

test("a page that starts over is told everything again", async ({ page }) => {
  await open(page);
  await inPage(page, "dev1", (fake) => { fake.hold = true; });
  await tabs(page).nth(1).click();
  await expect.poll(() => received(page, "dev1", "open-project")).toHaveLength(1);
  const document = await frameOf(page, "dev1");
  await document.evaluate(() => location.reload());
  await shows(page, "dev1", "api");
  expect(await received(page, "dev1", "init")).toMatchObject([{ visible: true, barProjects: ["/srv/app", "/srv/api", "/srv/site"] }]);

  // Nothing was asked for: it opens its project itself.
  await (await frameOf(page, "dev1")).evaluate(() => location.reload());
  await expect.poll(async () => (await received(page, "dev1", "init").catch(() => [])).length).toBe(1);
  await shows(page, "dev1", "api");
  expect(await received(page, "dev1", "open-project")).toEqual([]);

  // The hub's own page too.
  await tabs(page).nth(4).click();
  await shows(page, "dev2", "docs");
  await page.reload();
  await shows(page, "dev2", "docs");
  expect(await received(page, "dev2", "open-project")).toEqual([]);
  await expect(page.locator('iframe[title="dev1"]')).toHaveCount(0);
});

test("a page that never reports says so, and one of another version asks for an update", async ({ page }) => {
  await open(page);
  let body = "<!doctype html><title>Something else</title><p>Not pi-web</p>";
  machines.dev3.route("/", (_req, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end(body); });
  const show = async (name: string) => { await menuButton(page).click(); await page.getByRole("menuitem", { name: new RegExp(`^${name}`) }).click(); };
  await show("dev3");
  await expect(card(page)).toContainText("did not load within 15 seconds", { timeout: 20_000 });
  body = `<!doctype html><script>parent.postMessage({ source: "pi-web-hub", protocol: 2, type: "ready", version: "9.0.0" }, "${hub.url}")</script>`;
  await card(page).getByRole("button", { name: "Try again" }).click();
  await expect(card(page)).toContainText("Update both");
  await tabs(page).nth(0).click();
  await shows(page, "dev1", "app");

  const { port } = machines.dev3;
  await machines.dev3.close();
  machines.dev3 = await startMachine({ port, first: PROJECTS.dev3[0] });
});

test("the tab opens the folder the user works in", async ({ page }) => {
  await open(page);
  await inPage(page, "dev1", (fake) => fake.open({ projectRoot: "/srv/app", cwd: "/srv/app-worktrees/fix", label: "app" }));
  const cwds = async () => (await hub.api(page.request, "GET", "state")).bar.map(({ machineId, cwd }) => `${machineId} ${cwd}`);
  await expect.poll(cwds).toEqual(["dev1 /srv/app-worktrees/fix", "dev1 /srv/api", "dev1 /srv/site", "dev2 /srv/app", "dev2 /srv/docs"]);
  // The hub sends its state to browsers after up to 100 ms.
  await page.waitForTimeout(500);
  await tabs(page).nth(1).click();
  await shows(page, "dev1", "api");
  await tabs(page).nth(0).click();
  await shows(page, "dev1", "app");
  expect((await received(page, "dev1", "open-project")).at(-1)).toMatchObject({ projectRoot: "/srv/app", cwd: "/srv/app-worktrees/fix" });
});

test("a folder is saved once, again after a failure, and used before the hub has confirmed it", async ({ page }) => {
  await open(page);
  const updates: { route: Route; cwd: string }[] = [];
  await page.route("**/api/hub/bar", (route) => { updates.push({ route, cwd: route.request().postDataJSON().cwd }); });
  const work = () => inPage(page, "dev1", (fake) => fake.open({ projectRoot: "/srv/app", cwd: "/srv/app-worktrees/fix", label: "app" }));
  await work();
  await expect.poll(() => updates.length).toBe(1);
  await work();
  await work();
  await page.waitForTimeout(200);
  expect(updates.map(({ cwd }) => cwd)).toEqual(["/srv/app-worktrees/fix"]);
  // Left and back while it is still being saved.
  await tabs(page).nth(1).click();
  await shows(page, "dev1", "api");
  await tabs(page).nth(0).click();
  await shows(page, "dev1", "app");
  expect((await received(page, "dev1", "open-project")).at(-1)).toMatchObject({ projectRoot: "/srv/app", cwd: "/srv/app-worktrees/fix" });
  expect(updates).toHaveLength(1);

  await updates[0].route.fulfill({ status: 503, json: { error: "The hub could not save its data.", code: "hub_data_unavailable" } });
  await page.waitForTimeout(200);
  await work();
  await expect.poll(() => updates.length).toBe(2);
  await updates[1].route.continue();
  await expect.poll(async () => (await hub.api(page.request, "GET", "state")).bar[0].cwd).toBe("/srv/app-worktrees/fix");
});

test("a project chosen in a page that is still starting stays chosen", async ({ page }) => {
  await open(page);
  await (await frameOf(page, "dev1")).evaluate(() => localStorage.setItem("startDelay", "4000"));
  await page.reload();
  await expect(active(page)).toHaveAttribute("aria-label", /^dev1 · app/);
  await expect.poll(async () => (await received(page, "dev1", "init").catch(() => [])).length).toBe(1);
  await inPage(page, "dev1", (fake) => {
    const button = document.createElement("button");
    button.textContent = "Open api";
    button.onclick = () => fake.open({ projectRoot: "/srv/api", cwd: "/srv/api", label: "api" });
    document.body.append(button);
  });
  await page.frameLocator('iframe[title="dev1"]').getByRole("button", { name: "Open api" }).click();
  await shows(page, "dev1", "api");
  await page.waitForTimeout(300);
  await shows(page, "dev1", "api");
  expect(await received(page, "dev1", "open-project")).toEqual([]);
});

/** The hub as it is, with dev1 as given. The browser gets this state once. */
async function mockDev1(page: Page, fields: object) {
  const state = await hub.api(page.request, "GET", "state");
  Object.assign(state.machines[0], fields);
  await page.route("**/api/hub/events", (route) => route.fulfill({ contentType: "text/event-stream", body: `retry: 60000\ndata: ${JSON.stringify({ type: "state", state })}\n\n` }));
  await page.goto(`${hub.url}/hub`);
  await expect(tabs(page)).toHaveCount(5);
  return state;
}
const openManage = async (page: Page) => {
  await menuButton(page).click();
  await page.getByRole("menuitem", { name: "Manage machines…" }).click();
  return page.getByRole("dialog", { name: "Machines" });
};

test("a cancelled connection moves nobody when it succeeds after all", async ({ page }) => {
  await open(page);
  const [, , dev3] = (await hub.api(page.request, "GET", "state")).machines;
  let answer = () => {};
  await page.route("**/api/hub/machines", (route) => { answer = () => void route.fulfill({ status: 201, json: { machine: dev3 } }); });
  await menuButton(page).click();
  await page.getByRole("menuitem", { name: "Add machine…" }).click();
  const add = page.getByRole("dialog", { name: "Add a machine" });
  await add.getByLabel("Hub link").fill("https://dev3:30141/hub-link#token=t");
  const asked = page.waitForRequest("**/api/hub/machines");
  await add.getByRole("button", { name: "Connect" }).click();
  await asked;
  await add.getByRole("button", { name: "Cancel" }).click();
  const manage = await openManage(page);
  answer();
  await page.waitForTimeout(500);
  await expect(manage).toBeVisible();
  await shows(page, "dev1", "app");
});

test("a certificate accepted in a closed dialog leaves the next one open", async ({ page }) => {
  await mockDev1(page, { connection: "offline", code: "certificate_changed", reason: "The machine's certificate has changed." });
  await page.route("**/api/hub/machines/dev1/certificate", (route) => route.fulfill({ json: { saved: "AA:AA", presented: "BB:BB" } }));
  let answer = () => {};
  await page.route("**/api/hub/machines/dev1", (route) => { answer = () => void route.fulfill({ json: { machine: {} } }); });
  await card(page).getByRole("button", { name: "Check certificate…" }).click();
  const asked = page.waitForRequest((request) => request.method() === "PATCH");
  await page.getByRole("button", { name: "Accept new certificate" }).click();
  await asked;
  await page.keyboard.press("Escape");
  const manage = await openManage(page);
  answer();
  await page.waitForTimeout(500);
  await expect(manage).toBeVisible();
});

test("a new link for a machine with another certificate shows the old and the new one", async ({ page }) => {
  await mockDev1(page, { connection: "offline", code: "grant_revoked", reason: "The machine no longer accepts this hub." });
  let certificate: object = { status: 502, json: { error: "The machine cannot be reached.", code: "unreachable" } };
  await page.route("**/api/hub/machines/dev1/certificate", (route) => route.fulfill(certificate));
  const sent: object[] = [];
  await page.route("**/api/hub/machines/dev1", (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ status: 409, json: { error: "The machine's certificate has changed.", code: "certificate_changed", fingerprint: "BB:BB" } });
  });
  await card(page).getByRole("button", { name: "Connect again…" }).click();
  const dialog = page.getByRole("dialog", { name: "Connect dev1 again" });
  const link = "https://dev1:30141/hub-link#token=t";
  await dialog.getByLabel("Hub link").fill(link);
  // Without the old one there is nothing to compare, so nothing to agree to.
  await dialog.getByRole("button", { name: "Connect" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("The machine cannot be reached.");
  await expect(dialog.getByRole("button", { name: "Trust and connect" })).toHaveCount(0);
  certificate = { json: { saved: "AA:AA", presented: "BB:BB" } };
  await dialog.getByRole("button", { name: "Connect" }).click();
  await expect(dialog.getByRole("alert")).toContainText("somebody may be intercepting the connection");
  await expect(dialog.getByRole("alert")).toContainText(/Known to the hub\s*AA:AA\s*Shown by the machine now\s*BB:BB/);
  await dialog.getByRole("button", { name: "Trust and connect" }).click();
  await expect.poll(() => sent).toEqual([{ link }, { link }, { link, fingerprint: "BB:BB" }]);
});

test("signing out ends the hub in this browser, and asks first only if something would be lost", async ({ page }) => {
  await open(page);
  const other = await page.context().newPage();
  await other.goto(`${hub.url}/hub`);
  await shows(other, "dev1", "app");
  await tabs(page).nth(3).click();
  await shows(page, "dev2", "app");
  const questions: string[] = [];
  page.on("dialog", (dialog) => { questions.push(dialog.message()); void dialog.dismiss(); });
  const signOut = async () => {
    await menuButton(page).click();
    await page.getByRole("menuitem", { name: "Sign out of the hub" }).click();
  };
  // In a page that is not on screen.
  await inPage(page, "dev1", (fake) => { fake.dirty = true; });
  await signOut();
  await expect.poll(() => questions).toEqual(["Sign out of the hub? There may be unsaved changes, which would be lost: dev1."]);
  await page.waitForTimeout(300);
  await shows(page, "dev2", "app");
  expect((await page.request.get(`${hub.url}/api/hub/state`, { headers: { "Sec-Fetch-Site": "same-origin" } })).status()).not.toBe(401);

  await inPage(page, "dev1", (fake) => { fake.dirty = false; });
  await signOut();
  await expect(page).toHaveURL(`${hub.url}/login`);
  expect(questions).toHaveLength(1);
  expect((await page.request.get(`${hub.url}/api/hub/state`, { headers: { "Sec-Fetch-Site": "same-origin" } })).status()).toBe(401);
  await expect(other.getByRole("alertdialog", { name: "Signed out" })).toBeVisible();
});

test("the shell takes the colours of the machine on screen", async ({ page }) => {
  await open(page);
  const isDark = () => page.evaluate(() => document.documentElement.classList.contains("dark"));
  expect(await isDark()).toBe(false);
  await tabs(page).nth(3).click();
  await expect.poll(isDark).toBe(true);
  await tabs(page).nth(0).click();
  await expect.poll(isDark).toBe(false);
});

test("an ended sign-in is said, and signing in again goes on without a reload", async ({ page }) => {
  await open(page);
  await page.evaluate(() => { (window as unknown as { mark: number }).mark = 1; });
  await page.request.post(`${hub.url}/api/auth/logout`, { headers: { Origin: hub.url } });
  const signedOut = page.getByRole("alertdialog", { name: "Signed out" });
  await expect(signedOut).toBeVisible();
  await expect(signedOut.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login");
  await page.waitForTimeout(3000);
  expect(await page.evaluate(() => (window as unknown as { mark: number }).mark)).toBe(1);
  await hub.signIn(page.request);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(signedOut).toHaveCount(0);
  machines.dev2.setSummary({ projects: [project("/srv/app", "app", { state: "approval", approval: 1 }), project("/srv/docs", "docs")] });
  await expect(tabs(page).nth(3).locator(".project-bottom-waiting")).toHaveText("1");
  await expect(page.getByText("Not connected to the hub")).toHaveCount(0);
});

test("a hub without machines or tabs says what to do", async ({ page }) => {
  let state: { machines: unknown[]; bar: unknown[] } = { machines: [], bar: [] };
  await page.route("**/api/hub/events", (route) => route.fulfill({ contentType: "text/event-stream", body: `retry: 100\ndata: ${JSON.stringify({ type: "state", state })}\n\n` }));
  await page.goto(`${hub.url}/hub`);
  await expect(page.getByRole("heading", { name: "Add a machine" })).toBeVisible();
  await expect(page.getByLabel("Hub link")).toBeFocused();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(menuButton(page)).toHaveCount(0);
  state = { ...await hub.api(page.request, "GET", "state"), bar: [] };
  await expect(menuButton(page)).toHaveText("dev1");
  await expect(page.getByText(/Right-click a project in the rail/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Add a machine" })).toHaveCount(0);
});

test("signing out is possible without any machine", async ({ page }) => {
  await page.route("**/api/hub/events", (route) => route.fulfill({ contentType: "text/event-stream", body: `retry: 60000\ndata: ${JSON.stringify({ type: "state", state: { machines: [], bar: [] } })}\n\n` }));
  await page.goto(`${hub.url}/hub`);
  await page.getByRole("button", { name: "Sign out of the hub" }).click();
  await expect(page).toHaveURL(`${hub.url}/login`);
});
