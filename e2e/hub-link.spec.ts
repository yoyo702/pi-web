import { expect, test, type Page } from "./support/test";

const ACCESS = {
  protocol: "https", listenHost: "0.0.0.0", port: 30141, passwordRequired: true,
  addresses: [{ id: "lan", kind: "lan", label: "Wi-Fi", address: "192.168.1.5", origin: "https://192.168.1.5:30141", reachable: true }],
};

async function mockLists(page: Page) {
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
}

async function openSettingsPage(page: Page, name: string) {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name }).click();
  return dialog;
}

async function openRemoteAccess(page: Page, access: object = ACCESS) {
  await mockLists(page);
  await page.route("**/api/access", (route) => route.fulfill({ json: access }));
  await page.route("**/api/auth/pair", (route) => route.fulfill({ json: { token: "pair-token", expiresAt: Date.now() + 300_000 } }));
  return openSettingsPage(page, "Remote access");
}

test("creates a hub link only on request, copies it and offers a new one after it expires", async ({ page, context }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "the project rail Settings button is desktop-only");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  let creates = 0;
  await page.route("**/api/hub-link/create", (route) => {
    creates++;
    // The page clock is moved 10 minutes ahead below, so the second link must outlast that.
    return route.fulfill({ json: { token: `tok${creates}`, expiresAt: Date.now() + (creates === 1 ? 300_000 : 1_800_000) } });
  });
  const dialog = await openRemoteAccess(page);
  const connect = dialog.getByRole("button", { name: "Connect to a hub" });
  await expect(connect).toBeVisible();
  expect(creates).toBe(0);

  await dialog.getByLabel("Hub link address").selectOption("lan");
  await connect.click();
  const link = "https://192.168.1.5:30141/hub-link#token=tok1";
  await expect(dialog.getByText(link, { exact: true })).toBeVisible();
  await expect(dialog.getByText(/full access/)).toBeVisible();
  await expect(dialog.getByText(/Works once and expires at/)).toBeVisible();
  expect(creates).toBe(1);

  await dialog.getByRole("button", { name: "Copy hub link" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link);

  // After the expiry the link goes away and can be created again.
  await page.evaluate(() => {
    const real = Date.now;
    Date.now = () => real() + 10 * 60_000;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(dialog.getByText(link, { exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Create a new hub link" }).click();
  await expect(dialog.getByText("https://192.168.1.5:30141/hub-link#token=tok2", { exact: true })).toBeVisible();
  expect(creates).toBe(2);
});

test("a hub link that arrives after a refresh is not shown", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "the project rail Settings button is desktop-only");
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route("**/api/hub-link/create", async (route) => {
    await held;
    await route.fulfill({ json: { token: "late", expiresAt: Date.now() + 300_000 } });
  });
  const dialog = await openRemoteAccess(page);
  const connect = dialog.getByRole("button", { name: "Connect to a hub" });
  await connect.click();
  await dialog.getByRole("button", { name: "Refresh addresses" }).click();
  await expect(connect).toBeEnabled();
  const late = page.waitForResponse("**/api/hub-link/create");
  answer();
  await (await late).finished();
  await page.waitForTimeout(200);
  await expect(dialog.getByText(/#token=late/)).toHaveCount(0);
});

test("shows a refused hub link", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "the project rail Settings button is desktop-only");
  await page.route("**/api/hub-link/create", (route) => route.fulfill({ status: 403, json: { error: "Create hub links on the machine itself, not through a hub" } }));
  const dialog = await openRemoteAccess(page);
  await dialog.getByRole("button", { name: "Connect to a hub" }).click();
  await expect(dialog.getByText("Create hub links on the machine itself, not through a hub")).toBeVisible();
});

test("lists a connected hub under Devices and disconnects it", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "the project rail Settings button is desktop-only");
  const now = Date.now();
  let devices = [
    { id: "laptop", createdAt: now, lastSeenAt: now, userAgent: "curl/8", address: "127.0.0.1", via: "password", current: true },
    { id: "hub:g1", createdAt: now, lastSeenAt: now, address: "10.0.0.9", via: "hub", name: "Studio hub", current: false },
  ];
  const revoked: string[] = [];
  await mockLists(page);
  await page.route("**/api/auth/devices", (route) => route.fulfill({ json: { passwordRequired: true, devices } }));
  await page.route("**/api/auth/devices/revoke", (route) => {
    const { id } = route.request().postDataJSON() as { id: string };
    revoked.push(id);
    if (revoked.length === 1) return route.fulfill({ status: 503, json: { error: "Disconnected, but it could return after a restart", code: "revocation_not_saved" } });
    devices = devices.filter((device) => device.id !== id);
    return route.fulfill({ json: { current: false } });
  });
  const dialog = await openSettingsPage(page, "Devices");
  const list = dialog.getByRole("region", { name: "Signed-in devices" });
  await expect(list.getByText("Hub: Studio hub")).toBeVisible();
  await list.getByRole("button", { name: "Disconnect Studio hub" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Disconnected, but it could return after a restart");
  await list.getByRole("button", { name: "Disconnect Studio hub" }).click();
  await expect(list.getByText("Hub: Studio hub")).toHaveCount(0);
  expect(revoked).toEqual(["hub:g1", "hub:g1"]);
});

test("a machine without a password still lists and disconnects its hubs", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "the project rail Settings button is desktop-only");
  await mockLists(page);
  await page.route("**/api/auth/devices", (route) => route.fulfill({ json: { passwordRequired: false, devices: [{ id: "hub:g1", createdAt: 1, lastSeenAt: Date.now(), address: "10.0.0.9", via: "hub", name: "Studio hub", current: false }] } }));
  const dialog = await openSettingsPage(page, "Devices");
  await expect(dialog.getByText("Hub: Studio hub")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Disconnect Studio hub" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: /Sign out all other devices/ })).toHaveCount(0);
});

const HUB_TEST_SKIP = "the project rail Settings button is desktop-only";

test("offers the page's own address when every listed address is unreachable", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), HUB_TEST_SKIP);
  await page.route("**/api/hub-link/create", (route) => route.fulfill({ json: { token: "tokA", expiresAt: Date.now() + 300_000 } }));
  const access = { ...ACCESS, addresses: [{ ...ACCESS.addresses[0], reachable: false }] };
  const dialog = await openRemoteAccess(page, access);
  const origin = new URL(page.url()).origin;
  // A single option is plain text, not a chooser.
  await expect(dialog.getByLabel("Hub link address")).toHaveCount(0);
  await expect(dialog.getByText(`This address (${origin})`)).toBeVisible();
  await dialog.getByRole("button", { name: "Connect to a hub" }).click();
  await expect(dialog.getByText(`${origin}/hub-link#token=tokA`, { exact: true })).toBeVisible();
});

test("offers the page's own address when no address is listed", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), HUB_TEST_SKIP);
  await page.route("**/api/hub-link/create", (route) => route.fulfill({ json: { token: "tokB", expiresAt: Date.now() + 300_000 } }));
  const dialog = await openRemoteAccess(page, { ...ACCESS, addresses: [] });
  const origin = new URL(page.url()).origin;
  await dialog.getByRole("button", { name: "Connect to a hub" }).click();
  await expect(dialog.getByText(`${origin}/hub-link#token=tokB`, { exact: true })).toBeVisible();
});

test("switching the hub link address keeps the token and says when a loopback address only works locally", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), HUB_TEST_SKIP);
  let creates = 0;
  await page.route("**/api/hub-link/create", (route) => {
    creates++;
    return route.fulfill({ json: { token: "tokC", expiresAt: Date.now() + 300_000 } });
  });
  const dialog = await openRemoteAccess(page);
  const origin = new URL(page.url()).origin;
  const chooser = dialog.getByLabel("Hub link address");
  await expect(chooser.locator("option")).toHaveCount(2);
  await expect(chooser).toHaveValue("page");
  await expect(dialog.getByText(/only works for a hub on this computer/)).toBeVisible();

  await dialog.getByRole("button", { name: "Connect to a hub" }).click();
  await expect(dialog.getByText(`${origin}/hub-link#token=tokC`, { exact: true })).toBeVisible();
  await chooser.selectOption("lan");
  await expect(dialog.getByText("https://192.168.1.5:30141/hub-link#token=tokC", { exact: true })).toBeVisible();
  await expect(dialog.getByText(/only works for a hub on this computer/)).toHaveCount(0);
  expect(creates).toBe(1);
});

test("the hub's own page does not exist in pi-web", async ({ request }) => {
  expect((await request.get("/hub")).status()).toBe(404);
});
