import { expect, test, type Locator, type Page } from "./support/test";
import { frameOf, project, startHub, startMachine, type FakeMachine, type FakePage } from "./support/hub";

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

let hub: Awaited<ReturnType<typeof startHub>>;
const machines = {} as Record<Dev, FakeMachine>;

test.skip(({ isMobile }) => !isMobile, "The hub on phones");

test.beforeAll(async ({ isMobile }) => {
  test.skip(!isMobile, "The hub on phones");
  test.setTimeout(180_000);
  for (const name of NAMES) machines[name] = await start(name);
  hub = await startHub(hubPort, machinePort, NAMES.map((name) => ({ name, address: machines[name].address })));
});
test.afterAll(async () => {
  await hub?.stop();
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
  await expect.poll(async () => (await hub.api(page.request, "GET", "state")).machines.map(({ connection }) => connection)).toEqual(["online", "online", "online"]);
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
    "Close",
    "dev1 · app. Idle",
    "dev1 · api. Idle · 3 files with uncommitted Git changes",
    `dev1 · ${LONG}. Idle`,
    "dev2 · app. Idle",
    "dev2 · docs. Waiting for approval · 2 waiting for you",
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

  // The focus stays in the panel, both ways round.
  await panel(page).getByRole("button", { name: "Close", exact: true }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(panel(page).getByRole("button", { name: "Sign out of the hub" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(panel(page).getByRole("button", { name: "Close", exact: true })).toBeFocused();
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

test("turning the phone keeps the page and the project", async ({ page }) => {
  await open(page, { width: 390, height: 844 });
  await choose(page, "dev1", "dev1 · api");
  await inFrame(page, "dev1").getByLabel("Draft").fill("half a sentence");
  await openPanel(page, "dev1");
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(panel(page)).toHaveCount(0);
  const active = page.locator(".project-bottom-tab.is-active .project-bottom-select");
  await expect(active).toHaveAttribute("aria-label", /^dev1 · api\./);
  await page.locator(".project-bottom-select").nth(4).click();
  await shows(page, "dev2", "docs");
  await page.locator(".project-bottom-select").nth(1).click();
  await shows(page, "dev1", "api");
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
async function openKeyboard(page: Page, height: number) {
  await page.evaluate((visible) => {
    const viewport = window.visualViewport!;
    Object.defineProperties(viewport, { height: { configurable: true, value: visible }, offsetTop: { configurable: true, value: 0 } });
    viewport.dispatchEvent(new Event("resize"));
  }, height);
}
async function closeKeyboard(page: Page) {
  await page.evaluate(() => {
    const viewport = window.visualViewport! as unknown as Record<string, unknown>;
    delete viewport.height;
    delete viewport.offsetTop;
    window.visualViewport!.dispatchEvent(new Event("resize"));
  });
}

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
  await expect(row(page, "dev1 · p2")).toContainText("Closed");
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

test("an empty bar says so", async ({ page }) => {
  for (const { key } of (await hub.api(page.request, "GET", "state")).bar) await hub.api(page.request, "POST", "bar", { action: "remove", key });
  await open(page);
  await openPanel(page, "dev1");
  await expect(panel(page)).toContainText("No projects in the bottom bar");
  // Nothing to begin with, but the focus is in the panel.
  await expect(panel(page).locator("section")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(panel(page).getByRole("button", { name: "Close", exact: true })).toBeFocused();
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

test("pi-web itself works in it: menu, sidebar, Back and the way to another machine", async ({ page }) => {
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [], runningSessionIds: [] } }));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/agent/running/events", (route) => route.fulfill({ contentType: "text/event-stream", body: 'data: {"type":"running","runningSessionIds":[]}\n\n' }));
  const { token } = await (await page.request.post(`${machineUrl}/api/hub-link/create`, { data: {}, headers: { Origin: machineUrl } })).json();
  const { machine } = await hub.api<{ machine: { id: string; port: number } }>(page.request, "POST", "machines", { link: `${machineUrl}/hub-link#token=${token}`, name: "real" });
  try {
    await page.addInitScript(([port, id]) => {
      if (location.port === port) localStorage.setItem("pi-web:project-workspaces:v1", JSON.stringify({ activeId: "/srv/real", workspaces: [{ id: "/srv/real", projectRoot: "/srv/real", cwd: "/srv/real", label: "real project", sessionId: null, lastActive: 1 }] }));
      else if (window === parent && !localStorage.getItem("pi-web-hub:last:v1")) localStorage.setItem("pi-web-hub:last:v1", JSON.stringify({ machineId: id, projectRoot: null }));
    }, [String(machine.port), machine.id]);
    await page.setViewportSize({ width: 412, height: 839 });
    await page.goto(`${hub.url}/hub`);
    const real = inFrame(page, "real");
    const button = real.getByRole("button", { name: "Switch project" });
    await expect(button).toContainText("real project", { timeout: 30_000 });
    // The page's own navigation ends at the edge of the screen.
    const navigation = (await real.getByRole("navigation", { name: "Mobile navigation" }).boundingBox())!;
    expect(navigation.y + navigation.height).toBe(839);

    await button.tap();
    await expect(panel(page)).toBeVisible();
    await panel(page).getByRole("button", { name: "All projects on real" }).tap();
    const menu = real.getByRole("menu", { name: "Project workspaces" });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem").filter({ hasText: "real project" })).toBeVisible();
    // Its sidebar, and Back.
    await real.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Files" }).tap();
    await expect(button).toHaveCount(0);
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
  } finally {
    await hub.api(page.request, "DELETE", `machines/${machine.id}`);
  }
});
