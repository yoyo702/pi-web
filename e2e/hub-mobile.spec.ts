import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "./support/test";
import { frameOf, project, createHub, startMachine, type FakeMachine, type FakePage } from "./support/hub";

const machineUrl = `http://127.0.0.1:${process.env.PI_WEB_E2E_PORT ?? "30142"}`;
const hubPort = Number(process.env.PI_WEB_E2E_PORT ?? "30142") + 230;
const machinePort = hubPort + 10;

type FakeWindow = Window & { fake: FakePage };
type Dev = "dev1" | "dev2" | "dev3";

const LONG = "a-very-long-project-name-that-does-not-fit-on-one-line-of-a-small-phone";
const PROJECTS: Record<Dev, { projectRoot: string; cwd: string; label: string }[]> = {
  // The first project of both has the same path.
  dev1: [entry("/srv/app", "app"), entry("/srv/api", "api"), entry("/srv/long", LONG)],
  dev2: [entry("/srv/app", "app"), entry("/srv/docs", "docs")],
  dev3: [entry("/srv/three", "three")],
};
const NAMES = Object.keys(PROJECTS) as Dev[];
function entry(projectRoot: string, label: string) { return { projectRoot, cwd: projectRoot, label }; }

/** For the pi-web of this test run, which has to find it. */
let realCwd: string;
let hub: ReturnType<typeof createHub>;
const machines = {} as Record<Dev, FakeMachine>;

test.skip(({ isMobile }) => !isMobile, "The hub on phones");

test.beforeAll(async ({ isMobile }) => {
  test.skip(!isMobile, "The hub on phones");
  test.setTimeout(180_000);
  realCwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-e2e-hub-mobile-")));
  for (const name of NAMES) machines[name] = await start(name);
  hub = createHub(hubPort, machinePort, NAMES.map((name) => ({ name, address: machines[name].address })));
  await hub.start();
});
test.afterAll(async () => {
  await hub?.stop();
  if (realCwd) rmSync(realCwd, { recursive: true, force: true });
  await Promise.all(Object.values(machines).map((machine) => machine.close()));
});

async function start(name: Dev, port?: number) {
  const machine = await startMachine({ dark: name === "dev2", first: PROJECTS[name][0], ...(port && { port }) });
  // Git changes of the projects.
  for (const { cwd } of PROJECTS[name]) machine.folders.set(cwd, { changed: cwd === "/srv/api" ? 2 : 0, untracked: cwd === "/srv/api" ? 1 : 0 });
  machine.setSummary({ projects: PROJECTS[name].map(({ projectRoot, label }) => project(projectRoot, label)) });
  return machine;
}

/** Every test starts with five projects in the bar, three of dev1 and two of dev2, and all machines online. */
test.beforeEach(async ({ page }) => {
  // The first page is compiled when it is asked for.
  test.setTimeout(90_000);
  await hub.signIn(page.request);
  for (const name of NAMES) machines[name].setSummary({ projects: PROJECTS[name].map(({ projectRoot, label }) => project(projectRoot, label)), other: { working: 0, approval: 0 } });
  for (const { key } of (await hub.api(page.request, "GET", "state")).bar) await hub.api(page.request, "POST", "bar", { action: "remove", key });
  for (const machineId of ["dev1", "dev2"] as const) for (const item of PROJECTS[machineId]) await hub.api(page.request, "POST", "bar", { action: "add", machineId, ...item });
  // One that was offline in the test before: the hub's own next try may be half a minute away.
  await expect.poll(async () => {
    const offline = (await hub.api(page.request, "GET", "state")).machines.filter(({ connection }) => connection !== "online");
    for (const { id } of offline) await hub.api(page.request, "POST", `machines/${id}/retry`);
    return offline;
  }, { timeout: 20_000 }).toEqual([]);
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
});

const panel = (page: Page) => page.getByRole("dialog", { name: "Projects and machines" });
const row = (page: Page, name: string) => panel(page).getByRole("button", { name: new RegExp(`^${name}(\\.|$)`) });
const card = (page: Page) => page.locator(".hub-card").filter({ visible: true });
const inFrame = (page: Page, name: string) => page.frameLocator(`iframe[title="${name}"]`);
const inPage = async <T>(page: Page, name: string, run: (fake: FakePage) => T): Promise<T> =>
  (await (await frameOf(page, name)).evaluateHandle(() => (window as unknown as FakeWindow).fake)).evaluate(run) as Promise<T>;
const received = async (page: Page, name: string, type: string) => (await inPage(page, name, (fake) => fake.received)).filter((message) => message.type === type);
const kept = (page: Page) => page.locator("iframe").evaluateAll((frames) => frames.map((frame) => (frame as HTMLIFrameElement).title).sort());

/** The one frame on screen is this machine's, with this project open. */
async function shows(page: Page, name: string, label: string) {
  await expect(page.locator(`iframe[title="${name}"]`)).toBeVisible();
  await expect(page.locator("iframe").filter({ visible: true })).toHaveCount(1);
  await expect(inFrame(page, name).locator("#project")).toHaveText(label);
}

/** Opens the hub on dev1's first project and collects what must not happen. */
async function open(page: Page, size = { width: 412, height: 839 }) {
  await page.setViewportSize(size);
  const problems: string[] = [];
  page.on("console", (message) => { if (/same key|hydrat|Maximum update/i.test(message.text())) problems.push(message.text()); });
  page.on("pageerror", (error) => problems.push(String(error)));
  await page.goto(`${hub.url}/hub`);
  await shows(page, "dev1", "app");
  await page.evaluate(() => { (window as unknown as { mark: number }).mark = 1; });
  return problems;
}
const isSameDocument = (page: Page) => page.evaluate(() => (window as unknown as { mark?: number }).mark === 1);

/** With the project button in a machine's page. */
async function openPanel(page: Page, name: string) {
  await inFrame(page, name).getByRole("button", { name: "Switch project" }).tap();
  await expect(panel(page)).toBeVisible();
}
async function choose(page: Page, from: string, name: string) {
  await openPanel(page, from);
  await row(page, name).tap();
  await expect(panel(page)).toHaveCount(0);
}

/** The browser's own Back, also from a frame's entry. Not `page.goBack()`, which waits for the main frame. */
async function back(page: Page) {
  // Not sooner after opening something than a person could.
  await page.waitForTimeout(350);
  const client = await page.context().newCDPSession(page);
  const { currentIndex, entries } = await client.send("Page.getNavigationHistory");
  await client.send("Page.navigateToHistoryEntry", { entryId: entries[currentIndex - 1].id });
  await page.waitForTimeout(300);
  await client.detach();
}

async function expectTouchTargets(area: Locator, width: number) {
  const controls = await area.locator("button, input").filter({ visible: true }).all();
  expect(controls.length).toBeGreaterThan(1);
  for (const control of controls) {
    const box = (await control.boundingBox())!;
    const text = await control.evaluate((element) => element.getAttribute("aria-label") ?? element.textContent);
    expect(box.height, text!).toBeGreaterThanOrEqual(44);
    expect(box.width, text!).toBeGreaterThanOrEqual(44);
    expect(box.x, text!).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, text!).toBeLessThanOrEqual(width);
  }
}

for (const width of [320, 412]) test(`the project button opens one panel for all machines at ${width}px`, async ({ page }) => {
  machines.dev2.setSummary({ projects: [project("/srv/app", "app"), project("/srv/docs", "docs", { state: "approval", approval: 2 })] });
  machines.dev3.setSummary({ projects: [project("/srv/three", "three", { state: "working", working: 1 })] });
  const problems = await open(page, { width, height: 700 });
  // The page has the whole screen: no bar, no other row.
  await expect(page.getByRole("navigation", { name: "Pinned projects" })).toHaveCount(0);
  await expect(page.getByRole("button")).toHaveCount(0);
  expect(await page.locator('iframe[title="dev1"]').boundingBox()).toEqual({ x: 0, y: 0, width, height: 700 });

  await openPanel(page, "dev1");
  // The bottom bar's projects, then the machines, then the rest. Everything the bar says, in words.
  await expect.poll(async () => (await panel(page).getByRole("button").evaluateAll((items) => items.map((item) => item.getAttribute("aria-label") ?? item.textContent)))).toEqual([
    "Projects", "Recent sessions", "Inbox", "Saved", "Close",
    "dev1 · app. Idle",
    "dev1 · api. Idle · 3 files with uncommitted Git changes",
    `dev1 · ${LONG}. Idle`,
    "dev2 · app. Idle",
    "dev2 · docs. Waiting for approval · 2 waiting for you",
    "dev3 · three. Running",
    "dev1. Nothing running",
    "dev2. 2 waiting",
    "dev3. 1 working",
    "All projects on dev1",
    "Add machine…",
    "Manage machines…",
    "Sign out of the hub",
  ]);
  await expect(row(page, "dev2 · docs")).toContainText("Waiting for approval · 2 waiting for you");
  await expect(row(page, "dev1 · app")).toHaveAttribute("aria-current", "page");
  await expect(panel(page).locator('[aria-current="page"]')).toHaveCount(1);
  await expect(row(page, "dev1 · app")).toBeFocused();
  await expectTouchTargets(panel(page), width);
  expect(await panel(page).locator(".hub-switcher-list").evaluate((list) => list.scrollWidth <= list.clientWidth)).toBe(true);

  await panel(page).getByRole("button", { name: "Inbox", exact: true }).tap();
  await panel(page).getByRole("button", { name: "Waiting", exact: true }).tap();
  await expect(panel(page).getByText(/dev2 · 0 running · 2 waiting/)).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "dev2 · docs 2 waiting · Open project", exact: true })).toBeVisible();
  await expect(row(page, "dev1 · app")).toHaveCount(0);
  await panel(page).getByRole("button", { name: "Projects", exact: true }).tap();

  // The focus stays in the panel, both ways round.
  await panel(page).getByRole("button", { name: "Projects", exact: true }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(panel(page).getByRole("button", { name: "Sign out of the hub" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(panel(page).getByRole("button", { name: "Projects", exact: true })).toBeFocused();
  // It returns to the page with Escape, with the button and with a tap outside, which the page does not get.
  const clicks = await inPage(page, "dev1", (fake) => fake.clicks);
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => inPage(page, "dev1", () => document.hasFocus())).toBe(true);
  await openPanel(page, "dev1");
  await panel(page).getByRole("button", { name: "Close", exact: true }).tap();
  await expect(panel(page)).toHaveCount(0);
  await openPanel(page, "dev1");
  // On the page's own button.
  await page.touchscreen.tap(60, 36);
  await expect(panel(page)).toHaveCount(0);
  await page.waitForTimeout(300);
  await expect(panel(page)).toHaveCount(0);
  expect(await inPage(page, "dev1", (fake) => fake.clicks)).toBe(clicks + 2);

  // Straight to another machine's project, and to where a machine was left.
  await choose(page, "dev1", "dev2 · docs");
  await shows(page, "dev2", "docs");
  await expect.poll(() => inPage(page, "dev2", () => document.hasFocus())).toBe(true);
  await openPanel(page, "dev2");
  await expect(row(page, "dev2 · docs")).toHaveAttribute("aria-current", "page");
  await expect(row(page, "dev2")).toHaveAttribute("aria-current", "true");
  await row(page, "dev3").tap();
  await shows(page, "dev3", "three");
  expect(await isSameDocument(page)).toBe(true);
  expect(problems).toEqual([]);
});

test("Back closes the panel, then what is open in the page, and never leaves the hub", async ({ page }) => {
  await open(page);
  const pops = (name: string) => inPage(page, name, (fake) => fake.pops);
  await openPanel(page, "dev1");
  await back(page);
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => inPage(page, "dev1", () => document.hasFocus())).toBe(true);
  expect(await pops("dev1")).toBe(0);
  // An overlay in the page, as without the hub.
  const sidebar = inFrame(page, "dev1").getByRole("region", { name: "Sidebar" });
  await inFrame(page, "dev1").getByRole("button", { name: "Show sidebar" }).tap();
  await expect(sidebar).toBeVisible();
  await back(page);
  await expect(sidebar).toBeHidden();
  expect(await pops("dev1")).toBe(1);

  // A page may leave an entry behind. The panel still comes first.
  await inFrame(page, "dev1").getByRole("button", { name: "Show sidebar" }).tap();
  await inFrame(page, "dev1").getByRole("button", { name: "Choose session" }).tap();
  await openPanel(page, "dev1");
  await back(page);
  await expect(panel(page)).toHaveCount(0);
  expect(await pops("dev1")).toBe(1);

  // Another project of the same machine, then Back: it stays.
  await choose(page, "dev1", "dev1 · api");
  await shows(page, "dev1", "api");
  await inFrame(page, "dev1").getByRole("button", { name: "Show sidebar" }).tap();
  await inFrame(page, "dev1").getByRole("button", { name: "Choose session" }).tap();

  // One of another machine, while dev1's page stays with its unsaved work: Back must not reach it.
  await inPage(page, "dev1", (fake) => { fake.dirty = true; });
  await choose(page, "dev1", "dev2 · docs");
  await shows(page, "dev2", "docs");
  for (let press = 0; press < 3; press += 1) {
    await back(page);
    await shows(page, "dev2", "docs");
  }
  await expect(panel(page)).toHaveCount(0);
  expect(await pops("dev1")).toBe(1);
  expect(await pops("dev2")).toBe(0);
  await choose(page, "dev2", "dev1 · api");
  await inPage(page, "dev1", (fake) => { fake.dirty = false; });

  // And when that page is gone.
  await inFrame(page, "dev1").getByRole("button", { name: "Show sidebar" }).tap();
  await inFrame(page, "dev1").getByRole("button", { name: "Choose session" }).tap();
  await choose(page, "dev1", "dev2 · app");
  await shows(page, "dev2", "app");
  await expect.poll(() => kept(page)).toEqual(["dev2"]);
  await back(page);
  await back(page);
  await shows(page, "dev2", "app");
  expect(await isSameDocument(page)).toBe(true);
  expect(page.url()).toBe(`${hub.url}/hub`);

  // After a reload the older entries are still there.
  await inFrame(page, "dev2").getByRole("button", { name: "Show sidebar" }).tap();
  await inFrame(page, "dev2").getByRole("button", { name: "Choose session" }).tap();
  await page.reload();
  await shows(page, "dev2", "app");
  await openPanel(page, "dev2");
  await back(page);
  await expect(panel(page)).toHaveCount(0);
  await back(page);
  await shows(page, "dev2", "app");
  expect(await pops("dev2")).toBe(0);
  expect(await received(page, "dev2", "init")).toHaveLength(1);
});

test("Back does not load a page again that has started over, nor stop one that is starting", async ({ page }) => {
  await open(page);
  const count = (name: string) => inPage(page, name, () => performance.getEntriesByType("navigation").length && performance.timeOrigin);
  await (await frameOf(page, "dev1")).evaluate(() => location.reload());
  await expect.poll(async () => (await received(page, "dev1", "init").catch(() => [])).length).toBe(1);
  const loaded = await count("dev1");
  await openPanel(page, "dev1");
  await back(page);
  await expect(panel(page)).toHaveCount(0);
  await back(page);
  await shows(page, "dev1", "app");
  expect(await count("dev1")).toBe(loaded);

  let answer = () => {};
  await page.route((url) => url.port === String(machinePort + 1) && url.pathname === "/", (route) => { answer = () => void route.continue(); });
  await openPanel(page, "dev1");
  const asked = page.waitForRequest((request) => new URL(request.url()).port === String(machinePort + 1));
  await row(page, "dev2 · docs").tap();
  await asked;
  await back(page);
  await back(page);
  answer();
  await shows(page, "dev2", "docs");
  await openPanel(page, "dev2");
  await back(page);
  await expect(panel(page)).toHaveCount(0);
  await inFrame(page, "dev2").getByRole("button", { name: "Show sidebar" }).tap();
  await back(page);
  await expect(inFrame(page, "dev2").getByRole("region", { name: "Sidebar" })).toBeHidden();
  await shows(page, "dev2", "docs");
  expect(await isSameDocument(page)).toBe(true);
  expect(await received(page, "dev2", "init")).toHaveLength(1);
});

test("a page that takes back its own history entry does not close the panel", async ({ page }) => {
  await open(page);
  await inFrame(page, "dev1").getByRole("button", { name: "Show sidebar" }).tap();
  // As when pi-web closes its sidebar, but later than usual: the shell's entry is on top by then.
  await inPage(page, "dev1", (fake) => { fake.post({ type: "open-switcher" }); setTimeout(() => history.back(), 60); });
  await expect(panel(page)).toBeVisible();
  await page.waitForTimeout(500);
  await expect(panel(page)).toBeVisible();
  await back(page);
  await expect(panel(page)).toHaveCount(0);
  await shows(page, "dev1", "app");
});

test("another project can be chosen while a machine is offline or its page does not come", async ({ page }) => {
  const { port } = machines.dev1;
  await machines.dev1.close();
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(`${hub.url}/hub`);
  // Its page never loaded, so this button is the hub's.
  await expect(card(page)).toContainText(/dev1[\s\S]*(cannot be reached|was lost)/, { timeout: 15_000 });
  await expect(page.locator("iframe")).toHaveCount(0);
  await expectTouchTargets(card(page), 320);
  const button = card(page).getByRole("button", { name: "Switch project…" });
  await button.tap();
  await expect(row(page, "dev1 · api")).toHaveAttribute("aria-label", /^dev1 · api\. Offline: The /);
  await expect(row(page, "dev1 · api")).toContainText("Offline: The ");
  await expect(row(page, "dev1")).toContainText("Offline: The ");
  await expect(panel(page).getByRole("button", { name: "All projects on dev1" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(button).toBeFocused();
  // Also from a dialog, whose own button was in the panel.
  await button.tap();
  await panel(page).getByRole("button", { name: "Add machine…" }).tap();
  await expect(page.getByLabel("Hub link")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(button).toBeFocused();
  await button.tap();
  await back(page);
  await expect(panel(page)).toHaveCount(0);
  await button.tap();
  await row(page, "dev2 · docs").tap();
  await shows(page, "dev2", "docs");
  await expect.poll(() => inPage(page, "dev2", () => document.hasFocus())).toBe(true);

  // Online, but its page takes its time.
  machines.dev3.route("/", () => {});
  await openPanel(page, "dev2");
  await row(page, "dev3").tap();
  const late = page.getByRole("button", { name: "Switch project…" });
  await expect(late).toBeHidden();
  await expect(late).toBeVisible({ timeout: 6000 });
  await late.tap();
  await row(page, "dev2 · app").tap();
  await shows(page, "dev2", "app");

  machines.dev1 = await start("dev1", port);
  const third = machines.dev3.port;
  await machines.dev3.close();
  machines.dev3 = await start("dev3", third);
});

test("the panel leads to the page's own project menu", async ({ page }) => {
  await open(page);
  await openPanel(page, "dev1");
  await panel(page).getByRole("button", { name: "All projects on dev1" }).tap();
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => received(page, "dev1", "open-project-menu")).toHaveLength(1);
  await expect.poll(() => inPage(page, "dev1", () => document.hasFocus())).toBe(true);
});

test("keeps one machine's page, and more only for unsaved work", async ({ page }) => {
  await open(page);
  await choose(page, "dev1", "dev2 · docs");
  await expect.poll(() => kept(page)).toEqual(["dev2"]);
  await inPage(page, "dev2", (fake) => { fake.dirty = true; });
  await choose(page, "dev2", "dev1 · app");
  await shows(page, "dev1", "app");
  await page.waitForTimeout(1300);
  expect(await kept(page)).toEqual(["dev1", "dev2"]);
  // Without an answer nobody knows.
  await inPage(page, "dev1", (fake) => { fake.silent = true; });
  await openPanel(page, "dev1");
  await row(page, "dev3").tap();
  await shows(page, "dev3", "three");
  await page.waitForTimeout(1300);
  expect(await kept(page)).toEqual(["dev1", "dev2", "dev3"]);
  await inPage(page, "dev1", (fake) => { fake.silent = false; });
  await choose(page, "dev3", "dev2 · docs");
  await expect.poll(() => kept(page)).toEqual(["dev2"]);
  expect(await received(page, "dev2", "init")).toHaveLength(1);
});

test("turning the phone alone drops no page", async ({ page }) => {
  await open(page, { width: 390, height: 844 });
  await inPage(page, "dev1", (fake) => { fake.dirty = true; });
  await choose(page, "dev1", "dev2 · docs");
  await shows(page, "dev2", "docs");
  await inPage(page, "dev1", (fake) => { fake.dirty = false; });
  for (const size of [{ width: 844, height: 390 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await page.waitForTimeout(300);
    expect(await kept(page)).toEqual(["dev1", "dev2"]);
  }
  await choose(page, "dev2", "dev1 · app");
  await expect.poll(() => kept(page)).toEqual(["dev1"]);
  expect(await received(page, "dev1", "init")).toHaveLength(1);
});

/** Machines chosen faster than pages answer. By keyboard, from the page on screen; dev3's project is the sixth. */
async function shortcut(page: Page, from: string, index: number) {
  await (await frameOf(page, from)).evaluate((index) => (window as unknown as FakeWindow).fake.post({ type: "shortcut", index }), index);
}
/** `dev3` offline, so that going there needs no page; dev1 never answers whether it has unsaved work. */
async function prepareQuickSwitching(page: Page) {
  await hub.api(page.request, "POST", "bar", { action: "add", machineId: "dev3", ...PROJECTS.dev3[0] });
  await open(page);
  await inPage(page, "dev1", (fake) => { fake.dirty = true; });
  await choose(page, "dev1", "dev2 · app");
  await shows(page, "dev2", "app");
  const { port } = machines.dev3;
  await machines.dev3.close();
  await openPanel(page, "dev2");
  await expect(row(page, "dev3")).toHaveAttribute("aria-label", /Offline/, { timeout: 15_000 });
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  await inPage(page, "dev1", (fake) => { fake.silent = true; });
  return async () => { machines.dev3 = await start("dev3", port); };
}

test("a page left before it was asked is not dropped", async ({ page }) => {
  const restore = await prepareQuickSwitching(page);
  try {
    await inPage(page, "dev2", (fake) => { fake.dirty = true; });
    // Back and forth, so that nobody has been asked when it begins.
    await shortcut(page, "dev2", 0);
    await shows(page, "dev1", "app");
    await shortcut(page, "dev1", 3);
    await shows(page, "dev2", "app");
    await shortcut(page, "dev2", 5);
    await expect(card(page)).toContainText("dev3");
    await page.waitForTimeout(1500);
    expect(await kept(page)).toEqual(["dev1", "dev2"]);
    // It is asked now that it is hidden: once it has nothing to lose, it goes.
    await card(page).getByRole("button", { name: "Switch project…" }).tap();
    await row(page, "dev1 · app").tap();
    await shows(page, "dev1", "app");
    await inPage(page, "dev2", (fake) => { fake.dirty = false; });
    await shortcut(page, "dev1", 5);
    await expect.poll(() => kept(page)).toEqual(["dev1"]);
  } finally { await restore(); }
});

test("an answer from before the user went back to a page does not count", async ({ page }) => {
  const restore = await prepareQuickSwitching(page);
  try {
    // dev2 says that it has nothing to lose, while dev1 keeps the hub waiting.
    await shortcut(page, "dev2", 5);
    await expect(card(page)).toContainText("dev3");
    await expect.poll(async () => (await received(page, "dev2", "can-unload")).length).toBeGreaterThan(0);
    await card(page).getByRole("button", { name: "Switch project…" }).tap();
    await row(page, "dev2 · app").tap();
    await expect(page.locator('iframe[title="dev2"]')).toBeVisible();
    await inPage(page, "dev2", (fake) => { fake.dirty = true; });
    await shortcut(page, "dev2", 5);
    await expect(card(page)).toContainText("dev3");
    await page.waitForTimeout(1500);
    expect(await kept(page)).toEqual(["dev1", "dev2"]);
  } finally { await restore(); }
});

test("a page that starts while others are asked is asked too", async ({ page }) => {
  let answer = () => {};
  await page.route((url) => url.port === String(machinePort + 1) && url.pathname === "/", (route) => { answer = () => void route.continue(); });
  // As when pi-web comes back with something that is not saved.
  await page.addInitScript(() => localStorage.setItem("dirty", String(location.port)));
  await open(page);
  await inPage(page, "dev1", (fake) => { fake.dirty = true; fake.silent = true; });
  const { port } = machines.dev3;
  await machines.dev3.close();
  try {
    await choose(page, "dev1", "dev2 · app");
    await page.getByRole("button", { name: "Switch project…" }).tap();
    await expect(row(page, "dev3")).toHaveAttribute("aria-label", /Offline/, { timeout: 15_000 });
    await row(page, "dev3").tap();
    answer();
    await expect(card(page)).toContainText("dev3");
    await page.waitForTimeout(2500);
    expect(await kept(page)).toEqual(["dev1", "dev2"]);
    expect(await received(page, "dev2", "can-unload")).not.toHaveLength(0);
  } finally { machines.dev3 = await start("dev3", port); }
});

test("turning the phone keeps the page and the project", async ({ page }) => {
  await open(page, { width: 390, height: 844 });
  await choose(page, "dev1", "dev1 · api");
  await inFrame(page, "dev1").getByLabel("Draft").fill("half a sentence");
  await inPage(page, "dev1", (fake) => { fake.dirty = true; });
  await openPanel(page, "dev1");
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(panel(page)).toHaveCount(0);
  const active = page.locator(".project-bottom-tab.is-active .project-bottom-select");
  await expect(active).toHaveAttribute("aria-label", /^dev1 · api\./);
  await page.locator(".project-bottom-select").nth(4).click();
  await shows(page, "dev2", "docs");
  // It is a phone this way round too: one page, and more only for unsaved work.
  await page.waitForTimeout(300);
  expect(await kept(page)).toEqual(["dev1", "dev2"]);
  await page.locator(".project-bottom-select").nth(1).click();
  await shows(page, "dev1", "api");
  await expect.poll(() => kept(page)).toEqual(["dev1"]);
  // Back is safe here too, now that there are entries of the phone.
  await back(page);
  await shows(page, "dev1", "api");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".hub-bar")).toHaveCount(0);
  await shows(page, "dev1", "api");
  await expect.poll(() => kept(page)).toEqual(["dev1"]);
  await expect(inFrame(page, "dev1").getByLabel("Draft")).toHaveValue("half a sentence");
  expect(await received(page, "dev1", "init")).toHaveLength(1);
  // There is never neither: a page has its project button up to 640 px.
  await page.setViewportSize({ width: 641, height: 700 });
  await expect(active).toBeVisible();
  await expect(active).toHaveAttribute("aria-label", /^dev1 · api\./);
  await page.setViewportSize({ width: 640, height: 700 });
  await expect(page.locator(".hub-bar")).toHaveCount(0);
});

test("a page the phone has discarded comes back where it was", async ({ page }) => {
  await open(page);
  await choose(page, "dev1", "dev2 · docs");
  await shows(page, "dev2", "docs");
  await page.reload();
  await shows(page, "dev2", "docs");
  expect(await kept(page)).toEqual(["dev2"]);
  // Also in a new tab, as when the browser itself was ended.
  const other = await page.context().newPage();
  await page.close();
  await other.goto(`${hub.url}/hub`);
  await shows(other, "dev2", "docs");
});

/** The keyboard covers the lower part: browsers only change the visual viewport. */
async function openKeyboard(page: Page, height: number, { offsetTop = 0, scale = 1 } = {}) {
  await page.evaluate((values) => {
    const viewport = window.visualViewport!;
    for (const [name, value] of Object.entries(values)) Object.defineProperty(viewport, name, { configurable: true, value });
    viewport.dispatchEvent(new Event("resize"));
  }, { height, offsetTop, scale });
}
async function closeKeyboard(page: Page) {
  await page.evaluate(() => {
    const viewport = window.visualViewport! as unknown as Record<string, unknown>;
    delete viewport.height;
    delete viewport.offsetTop;
    delete viewport.scale;
    window.visualViewport!.dispatchEvent(new Event("resize"));
  });
}

test("the page ends above the keyboard, wherever the browser has moved the window", async ({ page }) => {
  await open(page, { width: 390, height: 800 });
  const box = () => page.locator('iframe[title="dev1"]').boundingBox();
  const whole = { x: 0, y: 0, width: 390, height: 800 };
  await openKeyboard(page, 480);
  await expect.poll(box).toEqual({ ...whole, height: 480 });
  // As iPhones do to keep the field in view.
  await openKeyboard(page, 480, { offsetTop: 120 });
  await expect.poll(box).toEqual({ ...whole, y: 120, height: 480 });
  // Zooming with two fingers shows a detail of the same, with the keyboard and without.
  await openKeyboard(page, 240, { offsetTop: 300, scale: 2 });
  await page.waitForTimeout(200);
  expect(await box()).toEqual({ ...whole, y: 120, height: 480 });
  await openKeyboard(page, 400, { offsetTop: 300, scale: 2 });
  await expect.poll(box).toEqual(whole);
  await closeKeyboard(page);
  await openKeyboard(page, 799.4);
  await page.waitForTimeout(200);
  expect(await box()).toEqual(whole);
  await closeKeyboard(page);

  // Held sideways too. The panel stays above the keyboard as well.
  await page.setViewportSize({ width: 800, height: 390 });
  await openKeyboard(page, 200);
  await expect.poll(async () => { const bar = (await page.locator(".hub-bar").boundingBox())!; return bar.y + bar.height; }).toBe(200);
  await closeKeyboard(page);
  expect(await received(page, "dev1", "init")).toHaveLength(1);
});

test("a removed last machine takes the panel with it", async ({ page }) => {
  const state = await hub.api(page.request, "GET", "state");
  let sent: object = state;
  await page.route("**/api/hub/events", (route) => route.fulfill({ contentType: "text/event-stream", body: `retry: 200\ndata: ${JSON.stringify({ type: "state", state: sent })}\n\n` }));
  await open(page);
  await openPanel(page, "dev1");
  sent = { machines: [], bar: [] };
  await expect(page.getByLabel("Hub link")).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  sent = state;
  await expect(page.locator("iframe")).toHaveCount(1);
  await page.waitForTimeout(300);
  await expect(panel(page)).toHaveCount(0);
});

test("machines are added and managed at 320px with the keyboard open", async ({ page }) => {
  await open(page, { width: 320, height: 568 });
  await openPanel(page, "dev1");
  await panel(page).getByRole("button", { name: "Add machine…" }).tap();
  await expect(panel(page)).toHaveCount(0);
  const add = page.getByRole("dialog", { name: "Add a machine" });
  const link = add.getByLabel("Hub link");
  await expect(link).toBeFocused();
  await expectTouchTargets(add, 320);
  // Smaller, and iPhones zoom into the field.
  expect(await link.evaluate((input) => parseFloat(getComputedStyle(input).fontSize))).toBeGreaterThanOrEqual(16);
  await openKeyboard(page, 300);
  for (const control of [link, add.getByLabel("Name"), add.getByRole("button", { name: "Connect" }), add.getByRole("button", { name: "Cancel" })]) {
    await control.evaluate((element) => element.scrollIntoView({ block: "nearest" }));
    const box = (await control.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(300);
  }
  await link.fill("https://example.com/");
  await add.getByRole("button", { name: "Connect" }).tap();
  await expect(add.getByRole("alert")).toContainText("not a hub link");
  await closeKeyboard(page);

  // A tap outside closes it and goes no further, Back closes it too, and the page has the focus again.
  const clicks = await inPage(page, "dev1", (fake) => fake.clicks);
  await page.touchscreen.tap(60, 10);
  await expect(add).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(await inPage(page, "dev1", (fake) => fake.clicks)).toBe(clicks);
  await expect.poll(() => inPage(page, "dev1", () => document.hasFocus())).toBe(true);
  await openPanel(page, "dev1");
  await panel(page).getByRole("button", { name: "Manage machines…" }).tap();
  const manage = page.getByRole("dialog", { name: "Machines" });
  await expectTouchTargets(manage, 320);
  await openKeyboard(page, 300);
  const done = manage.getByRole("button", { name: "Done" });
  await done.evaluate((element) => element.scrollIntoView({ block: "nearest" }));
  const box = (await done.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(300);
  expect(await manage.locator("section").evaluate((section) => section.scrollWidth <= section.clientWidth)).toBe(true);
  // Selecting text ends outside by accident.
  const name = (await manage.getByLabel("Name of dev3").boundingBox())!;
  await page.mouse.move(name.x + 10, name.y + 10);
  await page.mouse.down();
  await page.mouse.move(5, 5);
  await page.mouse.up();
  await expect(manage).toBeVisible();
  await back(page);
  await expect(manage).toHaveCount(0);
  await shows(page, "dev1", "app");
  await closeKeyboard(page);
});

test("signing out is reachable, also without any machine", async ({ page }) => {
  await open(page);
  await openPanel(page, "dev1");
  await panel(page).getByRole("button", { name: "Sign out of the hub" }).tap();
  await expect(page).toHaveURL(`${hub.url}/login`);

  await hub.signIn(page.request);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.route("**/api/hub/events", (route) => route.fulfill({ contentType: "text/event-stream", body: `retry: 60000\ndata: ${JSON.stringify({ type: "state", state: { machines: [], bar: [] } })}\n\n` }));
  await page.goto(`${hub.url}/hub`);
  await expect(page.getByLabel("Hub link")).toBeVisible();
  await expectTouchTargets(page.locator(".hub-page-cover"), 320);
  await page.getByRole("button", { name: "Sign out of the hub" }).tap();
  await expect(page).toHaveURL(`${hub.url}/login`);
});

test("a full bar scrolls, and says what is not known", async ({ page }) => {
  const state = await hub.api(page.request, "GET", "state");
  state.machines[1].connection = "connecting";
  state.bar = Array.from({ length: 36 }, (_, index) => {
    const machineId = index % 2 ? "dev2" : "dev1";
    const projectRoot = `/srv/p${index}`;
    return { key: JSON.stringify([machineId, projectRoot]), machineId, projectRoot, cwd: projectRoot, label: `p${index}`, changedFiles: 0 };
  });
  state.machines[0].projects = [project("/srv/p34", "p34"), project("/srv/p0", "p0")];
  await page.route("**/api/hub/events", (route) => route.fulfill({ contentType: "text/event-stream", body: `retry: 60000\ndata: ${JSON.stringify({ type: "state", state })}\n\n` }));
  await page.setViewportSize({ width: 320, height: 568 });
  await page.addInitScript(() => {
    localStorage.setItem("pi-web-hub:last:v1", JSON.stringify({ machineId: "dev1", projectRoot: "/srv/p34" }));
    // The machine's page has it open too.
    localStorage.setItem("project", JSON.stringify({ projectRoot: "/srv/p34", cwd: "/srv/p34", label: "p34" }));
  });
  await page.goto(`${hub.url}/hub`);
  await shows(page, "dev1", "p34");
  // Not through the page: its bar is not this one.
  await inPage(page, "dev1", (fake) => fake.post({ type: "open-switcher" }));
  await expect(row(page, "dev1 · p34")).toBeInViewport({ ratio: 1 });
  await expect(row(page, "dev1 · p34")).toBeFocused();
  await expect(row(page, "dev2 · p1")).toContainText("Connecting…");
  await expect(row(page, "dev1 · p2")).toContainText(/^dev1 · p2Closed — select to reopen$/);
  const list = panel(page).locator(".hub-switcher-list");
  expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  // Scrolling past its end moves nothing behind it, and the close button stays.
  await list.evaluate((element) => element.scrollTo(0, 0));
  await page.mouse.move(160, 300);
  await page.mouse.wheel(0, 9000);
  await expect(panel(page).getByRole("button", { name: "Sign out of the hub" })).toBeInViewport({ ratio: 1 });
  await expect(panel(page).getByRole("button", { name: "Close", exact: true })).toBeInViewport({ ratio: 1 });
  await page.mouse.wheel(0, 9000);
  expect(await page.evaluate(() => [scrollY, document.body.scrollTop, document.querySelector("main")!.scrollTop])).toEqual([0, 0, 0]);
});

test("an empty bar still offers searchable projects from every machine", async ({ page }) => {
  for (const { key } of (await hub.api(page.request, "GET", "state")).bar) await hub.api(page.request, "POST", "bar", { action: "remove", key });
  await open(page);
  await openPanel(page, "dev1");
  await expect(row(page, "dev1 · app")).toBeVisible();
  await panel(page).getByRole("searchbox").fill("three");
  await expect(row(page, "dev1 · app")).toHaveCount(0);
  await row(page, "dev3 · three").tap();
  await expect(inFrame(page, "dev3").locator("#project")).toHaveText("three");
  expect((await hub.api(page.request, "GET", "state")).bar).toHaveLength(0);
});

test("the safe areas are left free once", async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 839 });
  const client = await page.context().newCDPSession(page);
  await client.send("Emulation.setSafeAreaInsetsOverride" as never, { insets: { top: 40, bottom: 30 } } as never);
  await open(page);
  expect(await page.locator('iframe[title="dev1"]').boundingBox()).toEqual({ x: 0, y: 40, width: 412, height: 769 });
  await openPanel(page, "dev1");
  const section = (await panel(page).locator("section").boundingBox())!;
  expect(section.y).toBeGreaterThanOrEqual(40);
  expect(section.y + section.height).toBe(839);
  const last = panel(page).getByRole("button", { name: "Sign out of the hub" });
  await panel(page).locator(".hub-switcher-list").evaluate((list) => list.scrollTo(0, list.scrollHeight));
  const box = (await last.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(809);
});

/** The pi-web of this test run as a machine of the hub, with one project, without the user's conversations. */
async function openReal(page: Page, tabs: object[], run: (real: ReturnType<typeof inFrame>, button: Locator) => Promise<void>) {
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [], runningSessionIds: [] } }));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/agent/running/events", (route) => route.fulfill({ contentType: "text/event-stream", body: 'data: {"type":"running","runningSessionIds":[]}\n\n' }));
  const { token } = await (await page.request.post(`${machineUrl}/api/hub-link/create`, { data: {}, headers: { Origin: machineUrl } })).json();
  const { machine } = await hub.api<{ machine: { id: string; port: number } }>(page.request, "POST", "machines", { link: `${machineUrl}/hub-link#token=${token}`, name: "real" });
  try {
    await page.addInitScript(([port, id, tabs, cwd]) => {
      if (location.port === port) localStorage.setItem(`pi-web:workspace-tabs:${encodeURIComponent(cwd)}`, tabs);
      if (location.port === port) localStorage.setItem("pi-web:project-workspaces:v1", JSON.stringify({ activeId: cwd, workspaces: [{ id: cwd, projectRoot: cwd, cwd, label: "real project", sessionId: null, lastActive: 1 }] }));
      else if (window === parent && !localStorage.getItem("pi-web-hub:last:v1")) localStorage.setItem("pi-web-hub:last:v1", JSON.stringify({ machineId: id, projectRoot: null }));
    }, [String(machine.port), machine.id, JSON.stringify({ tabs, activeId: "pi", split: null }), realCwd]);
    await page.setViewportSize({ width: 412, height: 839 });
    await page.goto(`${hub.url}/hub`);
    const real = inFrame(page, "real");
    const button = real.getByRole("button", { name: "Switch project", exact: true });
    await expect(button).toContainText("real project", { timeout: 30_000 });
    await expect(button.locator(".project-mobile-machine")).toHaveText("real");
    // The page's own navigation ends at the edge of the screen.
    const navigation = (await real.getByRole("navigation", { name: "Mobile navigation" }).boundingBox())!;
    expect(navigation.y + navigation.height).toBe(839);
    await run(real, button);
  } finally {
    await hub.api(page.request, "DELETE", `machines/${machine.id}`);
  }
}

test("pi-web itself works in it: menu, sidebar, Back and the way to another machine", async ({ page }) => {
  await openReal(page, [], async (real, button) => {
    await button.tap();
    await expect(panel(page)).toBeVisible();
    await panel(page).getByRole("button", { name: "All projects on real" }).tap();
    const menu = real.getByRole("menu", { name: "Project workspaces" });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem").filter({ hasText: "real project" })).toBeVisible();
    // Its sidebar, and Back.
    await real.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Files" }).tap();
    await expect(button).toHaveCount(0);
    await expect(real.locator(".sidebar-machine-name")).toHaveText("real");
    await back(page);
    await expect(button).toBeVisible();
    // Closed by itself, which takes its entry back a moment later: the panel stays.
    await real.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Files" }).tap();
    await expect(button).toHaveCount(0);
    await real.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Workspace", exact: true }).tap();
    await button.tap();
    await expect(panel(page)).toBeVisible();
    await page.waitForTimeout(400);
    await row(page, "dev2 · docs").tap();
    await shows(page, "dev2", "docs");
    await back(page);
    await shows(page, "dev2", "docs");
  });
});

test("pi-web's composer and the terminal's keys stay above the keyboard", async ({ page }) => {
  const terminal = {
    id: "t1", title: "Shell", provider: "shell", state: "running", exitCode: null, cwd: realCwd, pid: 1, permissionMode: "confirm", launchMode: "new", noAltScreen: false, cols: 80, rows: 24,
    createdAt: "2026-08-03T00:00:00.000Z", endedAt: null, signal: null, bufferBytes: 0, bufferTruncated: false, history: [],
  };
  await page.routeWebSocket("**/api/terminals/t1/stream", () => {});
  await page.route(/\/api\/terminals(\/|\?)/, (route) => route.fulfill({ json: new URL(route.request().url()).pathname === "/api/terminals" ? { cwd: realCwd, terminals: [terminal], stats: null } : { terminal } }));
  await openReal(page, [{ id: "terminal:t1", label: "Shell", kind: "terminal", terminalId: "t1", cwd: realCwd, status: "running" }], async (real) => {
    const composer = real.getByPlaceholder("Message… Type / for commands, @ for files");
    const navigation = real.getByRole("navigation", { name: "Mobile navigation" });
    const area = async (element: Locator) => { const { y, height } = (await element.boundingBox())!; return { top: Math.round(y), bottom: Math.round(y + height) }; };
    /** The page's own lower edge is the keyboard's upper one, and `element` is above it: as far as without a keyboard, if `distance` is given. */
    const endsAbove = async (element: Locator, visible: { top: number; bottom: number }, distance?: number) => {
      await expect.poll(async () => (await area(navigation)).bottom).toBe(visible.bottom);
      const above = expect.poll(async () => (await area(navigation)).top - (await area(element)).bottom);
      if (distance === undefined) await above.toBeGreaterThanOrEqual(0); else await above.toBe(distance);
      expect((await area(element)).top).toBeGreaterThanOrEqual(visible.top);
    };
    await expect(composer).toBeVisible();
    await composer.tap();
    await composer.fill("half a sentence");
    await openKeyboard(page, 480);
    await endsAbove(composer, { top: 0, bottom: 480 });
    await openKeyboard(page, 480, { offsetTop: 100 });
    await endsAbove(composer, { top: 100, bottom: 580 });
    await closeKeyboard(page);
    await endsAbove(composer, { top: 0, bottom: 839 });
    await expect(composer).toHaveValue("half a sentence");

    await real.getByRole("tab", { name: "Shell" }).tap();
    const keys = real.getByLabel("Terminal shortcuts");
    await expect(keys).toBeVisible();
    const keysDistance = (await area(navigation)).top - (await area(keys)).bottom;
    await openKeyboard(page, 480);
    await endsAbove(keys, { top: 0, bottom: 480 }, keysDistance);
    // pi-web's own rule for the keyboard does not add to it.
    expect(await real.locator(".agent-terminal").evaluate((element) => (element as HTMLElement).style.height)).toBe("");
    await openKeyboard(page, 480, { offsetTop: 100 });
    await endsAbove(keys, { top: 100, bottom: 580 }, keysDistance);
    await closeKeyboard(page);
    await endsAbove(keys, { top: 0, bottom: 839 }, keysDistance);
  });
});

test("with relays and a name of its own, devices get certificates: a password and a QR code to install one, and removal asks first", async ({ page }) => {
  const relayUrl = "https://abcdefghijklmnopqrstuvwxyz.relay.example.com";
  const until = Date.now() + 80 * 86_400_000;
  const relays = ["https://relay.example.com", "https://relay-hk.example.com"].map(relay => ({ relay, state: "ready", reason: null, url: `https://abcdefghijklmnopqrstuvwxyz.${new URL(relay).hostname}`, certificateExpiresAt: until, domain: { accepted: true, reason: null } }));
  let domain: object | null = null;
  await page.route("**/api/hub/relay", async route => {
    const body = route.request().postDataJSON() as { domain?: string } | null;
    if (body && "domain" in body) domain = { name: body.domain, record: { name: `_tianforge.${body.domain}`, type: "TXT", value: "tianforge-hub=abcdefghijklmnopqrstuvwxyz" }, certificateExpiresAt: until, ready: true, reason: null };
    await route.fulfill({ json: { id: "abcdefghijklmnopqrstuvwxyz", relays, domain, url: domain ? "https://hub.example.com" : relayUrl, urls: [relayUrl] } });
  });
  let devices: object[] = [];
  const phone = { id: "7a1b", name: "My phone", createdAt: Date.now(), expiresAt: Date.now() + 800 * 86_400_000, installedAt: null, pendingUntil: Date.now() + 600_000 };
  await page.route("**/api/hub/device-certs", route => route.request().method() === "POST"
    ? (devices = [phone], route.fulfill({ json: { device: phone, password: "abcd-efgh-jkmn", url: `${relayUrl}/device-cert/${"t".repeat(43)}`, expiresAt: Date.now() + 600_000 } }))
    : route.fulfill({ json: { devices, relayUrl } }));
  let removed = false;
  await page.route("**/api/hub/device-certs/7a1b", route => { removed = true; devices = []; return route.fulfill({ json: { revoked: true } }); });
  await open(page);
  await openPanel(page, "dev1");
  await panel(page).getByRole("button", { name: "Manage machines…" }).tap();
  await page.getByRole("button", { name: "Hub devices & pairing" }).tap();
  // Two relays, and one name of its own for both, with the DNS records to add.
  await expect(page.getByRole("listitem", { name: "Relay relay-hk.example.com" })).toContainText("Connected");
  const own = page.getByRole("group", { name: "Name of your own" });
  await own.getByLabel("Own name").fill("hub.example.com");
  await own.getByRole("button", { name: "Save" }).tap();
  await expect(own).toContainText("_tianforge.hub.example.com");
  await expect(own).toContainText("tianforge-hub=abcdefghijklmnopqrstuvwxyz");
  await expect(page.locator(".hub-relay-url code")).toHaveText("https://hub.example.com");
  const certificates = page.getByRole("group", { name: "Device certificates" });
  await expect(certificates).toContainText("Until one is added, the relay address opens nothing");
  await certificates.getByLabel("Device name").fill("My phone");
  await certificates.getByRole("button", { name: "Add device" }).tap();
  await expect(certificates.getByLabel("Certificate password")).toHaveText("abcd-efgh-jkmn");
  await expect(certificates.locator(".hub-device-cert-new > svg")).toBeVisible();
  await expect(certificates.getByRole("listitem")).toContainText("waiting to be installed");
  page.once("dialog",()=>{}); // Keep the app dialog open for the assertions below.
  await certificates.getByRole("button", { name: "Remove" }).tap();
  const confirm = page.getByRole("alertdialog", { name: "Remove My phone?" });
  await expect(confirm).toBeVisible();
  expect(removed).toBe(false);
  await confirm.getByRole("button", {name:"Remove",exact:true}).tap();
  await expect.poll(() => removed).toBe(true);
  await expect(certificates.getByLabel("Certificate password")).toHaveCount(0);
});

test("offline relay still lists and revokes device certificates in the selected language", async ({page})=>{
  await page.addInitScript(()=>localStorage.setItem("pi-web:ui-language","zh"));
  await page.route("**/api/hub/relay",route=>route.fulfill({json:{id:null,relays:[],domain:null,url:null,urls:[]}}));
  const device = {id:"ab12",name:"Test phone",createdAt:1,installedAt:2,expiresAt:Date.now()+86400000};
  let removed=false;
  await page.route("**/api/hub/device-certs",route=>route.fulfill({json:{devices:removed?[]:[device],relayUrl:null}}));
  await page.route("**/api/hub/device-certs/ab12",route=>{
    expect(route.request().method()).toBe("DELETE");
    removed=true;
    return route.fulfill({json:{revoked:true}});
  });
  await open(page);
  await openPanel(page,"dev1");
  await panel(page).getByRole("button",{name:"Manage machines…"}).tap();
  await page.getByRole("button",{name:"Hub devices & pairing"}).tap();
  const certs=page.getByRole("group",{name:"设备证书"});
  await expect(certs.getByLabel("设备名称")).toBeDisabled();
  await expect(certs.getByRole("button",{name:"添加设备"})).toBeDisabled();
  page.once("dialog",()=>{});
  await certs.getByRole("button",{name:"移除",exact:true}).tap();
  const confirm=page.getByRole("alertdialog",{name:"移除 Test phone？"});
  await expect(confirm).toBeVisible();
  expect(removed).toBe(false);
  await confirm.getByRole("button",{name:"移除",exact:true}).tap();
  await expect(certs.getByText("Test phone")).toHaveCount(0);
  expect(removed).toBe(true);
});

test("a second browser scans a Hub QR, needs approval and can be signed out independently", async ({ page, browser }) => {
  await open(page);
  await openPanel(page, "dev1");
  await panel(page).getByRole("button", { name: "Manage machines…" }).tap();
  await page.getByRole("button", { name: "Hub devices & pairing" }).tap();
  const devices = page.getByRole("dialog", { name: "Hub devices" });
  // No relay yet; a link that is not one is refused in words.
  const relay = devices.getByRole("region", { name: "Relay" });
  await relay.getByLabel("Relay link").fill("https://relay.example.com");
  await relay.getByRole("button", { name: "Use relay" }).tap();
  await expect(relay.getByRole("alert")).toContainText("not a relay link");
  await devices.getByRole("button", { name: "Pair a device" }).tap();
  const pixels = await devices.locator(".hub-pair svg").evaluate(async svg => {
    const image = new Image();
    image.src = "data:image/svg+xml," + encodeURIComponent(new XMLSerializer().serializeToString(svg));
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 256;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(image, 0, 0, 256, 256);
    return [...ctx.getImageData(0, 0, 256, 256).data];
  });
  const { default: decode } = await import("jsqr");
  const url = decode(new Uint8ClampedArray(pixels), 256, 256)!.data;
  expect(url.startsWith(hub.url + "/device-pair#token=")).toBe(true);
  const phone = await browser.newContext();
  try {
    const visitor = await phone.newPage();
    await visitor.goto(url);
    await expect(visitor).toHaveURL(hub.url + "/device-pair");
    await expect(visitor.locator("strong")).toHaveText(/^\d{6}$/);
    await expect(devices.getByLabel("Verification code")).toHaveText(await visitor.locator("strong").innerText());
    expect((await phone.request.get(hub.url + "/api/hub/state")).status()).toBe(401);
    await devices.getByRole("button", { name: "Approve pairing" }).tap();
    await expect(visitor).toHaveURL(hub.url + "/hub");
    const device = devices.locator(".settings-device-row").filter({ hasText: "Signed in with QR code" });
    await device.getByRole("button").tap();
    await expect(device).toHaveCount(0);
    expect((await phone.request.get(hub.url + "/api/hub/state")).status()).toBe(401);
  } finally { await phone.close(); }
});

test("closing an offline alert with no other node leaves the mobile switcher usable", async ({ page }) => {
  const state = await hub.api(page.request, "GET", "state");
  for (const machine of state.machines) Object.assign(machine, { connection: "offline", reason: "Connection lost", code: "unreachable" });
  await page.route("**/api/hub/events", route => route.fulfill({ contentType: "text/event-stream", body: `retry: 60000\ndata: ${JSON.stringify({ type: "state", state })}\n\n` }));
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(hub.url + "/hub");
  await card(page).getByRole("button", { name: "Close" }).tap();
  await expect(card(page)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", { name: "Details" })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Switch project…" }).tap();
  await expect(panel(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Details" }).tap();
  await expect(card(page)).toContainText("Connection lost");
});
