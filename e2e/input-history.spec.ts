import { expect, test } from "@playwright/test";
import { mockRunningSession } from "./support/mock-running-session";

// Touch screens have no ↑ key: the "Input history" button lists sent messages.
test("the Input history button puts an earlier message into the input box", async ({ page }) => {
  // The mobile "Install TianForge" prompt sits over the input bar; dismiss it like a returning user.
  await page.addInitScript(() => window.sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await mockRunningSession(page, undefined, {
    busy: false,
    messages: [
      { role: "user", content: "Start the task", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "Working on it" }], stopReason: "stop", timestamp: 2 },
      { role: "user", content: "Now run the tests", timestamp: 3 },
      { role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop", timestamp: 4 },
    ],
    entryIds: ["user-1", "a-1", "user-2", "tip"],
  });
  const button = page.getByRole("button", { name: "Input history" });
  await button.click();
  const menu = page.getByRole("listbox", { name: "Input history" });
  await expect(menu.getByRole("option")).toHaveText(["1Start the task", "2Now run the tests"]);
  // The button closes it again.
  await button.click();
  await expect(menu).toBeHidden();
  await button.click();
  await menu.getByRole("option", { name: /Start the task/ }).click();
  await expect(menu).toBeHidden();
  await expect(page.getByRole("textbox").last()).toHaveValue("Start the task");
});
