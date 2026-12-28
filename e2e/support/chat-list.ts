import type { Locator, Page } from "@playwright/test";

/** Chooses from the menu of a chat in any list. */
export async function chatAction(page: Page, title: string, action: string, list: Page | Locator = page) {
  const menu = list.getByRole("button", { name: `Manage ${title}`, exact: true }).first();
  await menu.hover();
  await menu.click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}

/** Deletes it, with the answer in the row itself. */
export async function deleteChat(page: Page, title: string, list: Page | Locator = page) {
  await chatAction(page, title, "Delete…", list);
  await list.getByRole("button", { name: "Delete", exact: true }).click();
}
