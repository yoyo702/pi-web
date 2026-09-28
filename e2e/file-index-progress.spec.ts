import { expect, test } from "@playwright/test";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("shows how far a slow file index got and cancels the search", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "the Explorer search is the same component on phones");
  const root = realpathSync(mkdtempSync(join(tmpdir(), `pi-web-e2e-index-${testInfo.project.name}-`)));
  writeFileSync(join(root, "a.txt"), "a\n");
  await page.request.post("/api/cwd/validate", { data: { cwd: root } });
  await page.route("**/api/favorites/files", (route) => route.fulfill({ json: { files: [] } }));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [
    { id: "session-index", path: "/tmp/pi-web-e2e/index.jsonl", cwd: root, projectRoot: root,
      created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 1, firstMessage: "index" },
  ], runningSessionIds: [] } }));
  // The search itself never answers, like a first index of a huge project.
  let searchAborted = false;
  await page.route("**/api/file-index?*", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("progress") === "1") { await route.fulfill({ json: { indexing: true, files: 12345 } }); return; }
    if (!url.searchParams.get("q")) { await route.continue(); return; }
    page.on("requestfailed", (request) => { if (request === route.request()) searchAborted = true; });
  });

  await page.goto("/");
  await expect(page.getByRole("searchbox", { name: "Search Pi sessions" })).toBeAttached();
  await page.getByRole("button", { name: "Show file panel" }).click();
  await page.getByRole("combobox", { name: "Search files" }).fill("needle");

  const pending = page.getByRole("status").filter({ hasText: "Indexing files… 12,345 found" });
  await expect(pending).toBeVisible();
  await pending.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("Search canceled")).toBeVisible();
  await expect(pending).toHaveCount(0);
  await expect.poll(() => searchAborted).toBe(true);
  // A new query clears the canceled state right away.
  await page.getByRole("combobox", { name: "Search files" }).fill("needle2");
  await expect(page.getByText("Search canceled")).toHaveCount(0);

  // With nothing being built, the real endpoint says so.
  const idle = await page.request.get(`/api/file-index?${new URLSearchParams({ cwd: root, progress: "1" })}`);
  expect(await idle.json()).toEqual({ indexing: false, files: 0 });
});
