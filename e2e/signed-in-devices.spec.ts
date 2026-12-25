import { expect, test, type Page } from "./support/test";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";
const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const IPAD = "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

async function openDevices(page: Page) {
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: "Devices" }).click();
  return dialog;
}

test("lists signed-in devices and signs one out, or every other one", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "the project rail Settings button is desktop-only");
  const now = Date.now();
  let devices = [
    { id: "laptop", createdAt: now - 7_200_000, lastSeenAt: now, userAgent: MAC, address: "127.0.0.1", via: "password", current: true },
    { id: "phone", createdAt: now - 3_600_000, lastSeenAt: now - 5 * 60_000, userAgent: PHONE, address: "192.168.1.20", via: "pair", current: false },
    { id: "tablet", createdAt: now - 3_600_000, lastSeenAt: now - 3 * 3_600_000, userAgent: IPAD, address: "192.168.1.21", via: "password", current: false },
  ];
  const revoked: string[] = [];
  let revokedOthers = false;
  await page.route("**/api/auth/devices", (route) => route.fulfill({ json: { passwordRequired: true, devices } }));
  await page.route("**/api/auth/devices/revoke", (route) => {
    const { id } = route.request().postDataJSON() as { id: string };
    if (id === "tablet" && !revoked.includes("tablet-refused")) {
      revoked.push("tablet-refused");
      return route.fulfill({ status: 404, json: { error: "That device is already signed out" } });
    }
    revoked.push(id);
    devices = devices.filter((device) => device.id !== id);
    return route.fulfill({ json: { current: false } });
  });
  await page.route("**/api/auth/devices/revoke-others", (route) => {
    revokedOthers = true;
    devices = devices.filter((device) => device.current);
    return route.fulfill({ json: { devices } });
  });

  const dialog = await openDevices(page);
  const list = dialog.getByRole("region", { name: "Signed-in devices" });
  await expect(list.getByText("Chrome on macOS")).toBeVisible();
  await expect(list.getByText("This device")).toBeVisible();
  await expect(list.getByText("Active 5 min ago · 192.168.1.20 · Signed in with QR code")).toBeVisible();
  await expect(list.getByText("Safari on iPad")).toBeVisible();

  await list.getByRole("button", { name: "Sign out Safari on iPhone" }).click();
  await expect(list.getByText("Safari on iPhone")).toHaveCount(0);
  expect(revoked).toEqual(["phone"]);

  // A refused sign-out keeps its reason on screen after the list refreshes.
  await list.getByRole("button", { name: "Sign out Safari on iPad" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("That device is already signed out");
  await expect(list.getByText("Safari on iPad")).toBeVisible();

  let confirmText = "";
  page.once("dialog", (confirm) => { confirmText = confirm.message(); void confirm.accept(); });
  const others = dialog.getByRole("button", { name: /Sign out all other devices/ });
  await expect(others).toContainText("1 other device");
  await others.click();
  await expect(list.getByText("Safari on iPad")).toHaveCount(0);
  expect(revokedOthers).toBe(true);
  expect(confirmText).toBe("Sign out every other device? They will need the password or a new QR code to sign in again.");
  await expect(others).toBeDisabled();
  await expect(list.getByText("Chrome on macOS")).toBeVisible();
});

test("without a password there are no sign-ins to manage", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "the project rail Settings button is desktop-only");
  // The e2e server runs without PI_WEB_PASSWORD; the real endpoint says so.
  const dialog = await openDevices(page);
  await expect(dialog.getByText(/No password is set/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: /Sign out all other devices/ })).toHaveCount(0);
});

test("the sign-out-all confirmation leaves out the hub this page is open in, which stays connected", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "the project rail Settings button is desktop-only");
  const now = Date.now();
  await page.route("**/api/auth/devices", (route) => route.fulfill({ json: { passwordRequired: true, devices: [
    { id: "hub:g1", createdAt: now, lastSeenAt: now, address: "10.0.0.9", via: "hub", name: "Studio hub", current: true },
    { id: "laptop", createdAt: now, lastSeenAt: now, userAgent: MAC, address: "127.0.0.1", via: "password", current: false },
  ] } }));
  const dialog = await openDevices(page);
  let confirmText = "";
  page.once("dialog", (confirm) => { confirmText = confirm.message(); void confirm.dismiss(); });
  await dialog.getByRole("button", { name: /Sign out all other devices/ }).click();
  await expect.poll(() => confirmText).toBe("Sign out every other device? They will need the password or a new QR code to sign in again.");
});

test("the sign-out-all confirmation mentions connected hubs", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "the project rail Settings button is desktop-only");
  const now = Date.now();
  const devices = [
    { id: "laptop", createdAt: now, lastSeenAt: now, userAgent: MAC, address: "127.0.0.1", via: "password", current: true },
    { id: "hub:g1", createdAt: now, lastSeenAt: now, address: "10.0.0.9", via: "hub", name: "Studio hub", current: false },
  ];
  await page.route("**/api/auth/devices", (route) => route.fulfill({ json: { passwordRequired: true, devices } }));
  await page.route("**/api/auth/devices/revoke-others", (route) => route.fulfill({ json: { devices: devices.slice(0, 1) } }));
  const dialog = await openDevices(page);
  let confirmText = "";
  page.once("dialog", (confirm) => { confirmText = confirm.message(); void confirm.accept(); });
  await dialog.getByRole("button", { name: /Sign out all other devices/ }).click();
  await expect.poll(() => confirmText).toBe("Sign out every other device? They will need the password or a new QR code to sign in again. Connected hubs are disconnected too and need a new link.");
});
