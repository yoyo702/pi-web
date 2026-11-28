import { expect, test } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";

test("recovery shows server progress after reopening, and cancellation clears the busy state", async ({ page }) => {
  await mockRunningSession(page, undefined, { busy: false });
  let status = { status: "running", phase: "summarizing", startedAt: 100, updatedAt: 200, totalBytes: 1000, completedBytes: 300, segmentsCompleted: 2, backup: "/tmp/recovery.bak", error: "", requestStage: "receiving_summary", requestStartedAt: Date.now(), outputChars: 1500, model: "test/summary-model", resumedSegments: 2, budgetMs: 1800000, requestIdleTimeoutMs: 120000, requestMaxDurationMs: 600000 };
  const commands: Array<Record<string, unknown>> = [];
  await page.route(`**/api/agent/${session.id}`, (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { running: true, state: { isCompacting: status.status === "running", contextRecovery: status } } });
    const command = route.request().postDataJSON();
    commands.push(command);
    if (command.type === "abort_compaction") status = { ...status, status: "cancelled", error: "Context recovery cancelled; original history was preserved" };
    return route.fulfill({ json: { success: true, data: { started: true } } });
  });
  await page.getByRole("button", { name: "Session info" }).click();
  let check = page.getByRole("region", { name: "Session file check" });
  await expect(check).toContainText("Summarizing history · 30% · segment 3");
  await expect(check).toContainText("Receiving summary · 1,500 characters");
  await expect(check).toContainText("times out after 120s without output, with a 10-minute maximum");
  await expect(check).toContainText("Resumed from 2 saved summary segments.");
  await expect(check).toContainText("Total budget: 30 minutes.");
  await page.getByRole("button", { name: "Session info" }).click();
  await expect(check).toBeHidden();
  await page.getByRole("button", { name: "Session info" }).click();
  check = page.getByRole("region", { name: "Session file check" });
  await expect(check).toContainText("Summarizing history · 30% · segment 3");
  await check.getByRole("button", { name: "Cancel recovery", exact: true }).click();
  await expect(check.getByRole("button", { name: "Recover context", exact: true })).toBeEnabled();
  await expect(check.getByRole("alert")).toContainText("original history was preserved");
  expect(commands).toEqual([{ type: "abort_compaction" }]);
});

test("recovery starts in the background and reports completion from server status", async ({ page }) => {
  await mockRunningSession(page, undefined, { busy: false });
  let started = false;
  let completed = false;
  const commands: Array<Record<string, unknown>> = [];
  await page.route(`**/api/agent/${session.id}`, (route) => {
    if (route.request().method() === "POST") {
      commands.push(route.request().postDataJSON());
      started = true;
      return route.fulfill({ json: { success: true, data: { started: true } } });
    }
    return route.fulfill({ json: { running: true, state: { isCompacting: started && !completed, contextRecovery: started ? {
      status: completed ? "completed" : "running", phase: "summarizing", startedAt: 100, updatedAt: 200,
      totalBytes: 1000, completedBytes: 500, segmentsCompleted: 3, backup: "/tmp/original.bak",
    } : null } } });
  });
  await page.getByRole("button", { name: "Session info" }).click();
  const check = page.getByRole("region", { name: "Session file check" });
  await check.getByRole("button", { name: "Recover context", exact: true }).click();
  await expect(check).toContainText("Summarizing history · 50% · segment 4");
  completed = true;
  await expect(check).toContainText("Context recovered. Original history and session ID preserved. Backup: /tmp/original.bak");
  await expect(check.getByRole("button", { name: "Recover context", exact: true })).toBeEnabled();
  expect(commands).toEqual([{ type: "recover_context", background: true }]);
});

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
