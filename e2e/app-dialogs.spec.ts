// The app's questions themselves: nothing answers them for this test, as support/dialogs.ts does elsewhere.
import { expect, test } from "@playwright/test";

test("questions are the app's own dialog: Enter agrees, Escape does not, and the page behind keeps its place", async ({ page, isMobile }) => {
  const native: string[] = [];
  page.on("dialog", (dialog) => { native.push(dialog.message()); void dialog.dismiss(); });
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  const { id, bots } = await (await page.request.patch("/api/bots", { data: { action: "create", bot: { name: `Dialogs ${Date.now()}` } } })).json();
  const { name } = bots.find((bot: { id: string }) => bot.id === id);
  await page.goto("/");
  if (isMobile) await page.getByRole("button", { name: "Switch project" }).click();
  await page.getByRole("button", { name: `Settings of ${name}` }).filter({ visible: true }).click();
  const settings = page.getByRole("main", { name: `${name} settings` }), question = page.getByRole("alertdialog");
  // Phones choose the page from a list.
  if (isMobile) await settings.getByRole("combobox", { name: "All settings" }).selectOption({ label: "Pause and delete" });
  else await settings.getByRole("button", { name: "Pause and delete" }).click();
  await settings.getByRole("button", { name: "Delete…" }).click();
  await expect(question).toHaveAccessibleName(`Delete “${name}” with its role, memory, schedules, workspace and local worktrees?`);
  await expect(question).toContainText("This cannot be undone.");
  await expect(question.getByRole("button", { name: "Delete" })).toBeFocused();
  // Tab stays inside, and Escape closes the question only.
  for (let index = 0; index < 3; index++) await page.keyboard.press("Tab");
  expect(await question.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(question).toHaveCount(0);
  await expect(settings).toBeVisible();
  await expect(settings.getByRole("button", { name: "Delete…" })).toBeFocused();
  await settings.getByRole("button", { name: "Delete…" }).click();
  await page.keyboard.press("Enter");
  await expect(settings).toHaveCount(0);
  expect((await (await page.request.get("/api/bots")).json()).bots.some((bot: { id: string }) => bot.id === id)).toBe(false);
  expect(native).toEqual([]);
});
