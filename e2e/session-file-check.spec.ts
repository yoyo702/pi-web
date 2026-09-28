import { expect, test } from "@playwright/test";
import { mockRunningSession, session } from "./support/mock-running-session";

test("Session info checks the session file and repairs it", async ({ page }) => {
  let repaired = false;
  await page.route(`**/api/sessions/${session.id}/diagnose`, (route) => {
    if (route.request().method() === "POST") {
      repaired = true;
      return route.fulfill({ json: { size: 900, entries: 3, issues: [], repairable: false, backup: `${session.path}.1790000000000.bak` } });
    }
    return route.fulfill({ json: repaired
      ? { size: 900, entries: 3, issues: [], repairable: false }
      : { size: 1000, entries: 3, repairable: true, issues: [
        { kind: "truncated-last-line", count: 1, lines: [5], fixable: true, message: "The last line was cut off mid-write. Repair drops it." },
        { kind: "conflicting-id", count: 2, lines: [3, 4], fixable: false, message: "2 entries reuse an earlier entry's ID with different content. Repair leaves them alone." },
      ] } });
  });
  await mockRunningSession(page, undefined, { busy: false });

  await page.getByRole("button", { name: "Session info" }).click();
  const check = page.getByRole("region", { name: "Session file check" });
  await check.getByRole("button", { name: "Check file" }).click();
  await expect(check.getByText("The last line was cut off mid-write. Repair drops it.")).toBeVisible();
  await expect(check.getByText("(lines 3, 4)")).toBeVisible();

  page.once("dialog", (confirm) => void confirm.accept());
  await check.getByRole("button", { name: "Repair 1 problem" }).click();
  await expect(check.getByText(/Repaired\. The original is saved as .*\.bak/)).toBeVisible();
  await expect(check.getByText("No problems found in 3 entries.")).toBeVisible();
  await expect(check.getByRole("button", { name: /Repair/ })).toHaveCount(0);
  expect(repaired).toBe(true);
});
