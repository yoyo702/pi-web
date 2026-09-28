import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Starred files live in the server's archive (mocked here in memory); recent
// files in this browser. The projects are temp folders, so file listing and
// search run against real, disposable files.

type FavoriteFile = { path: string; projectRoot: string; favoritedAt: number };

async function mockFavoriteFiles(page: Page) {
  const favorites: FavoriteFile[] = [];
  const patches: Array<Record<string, unknown>> = [];
  await page.route("**/api/favorites/files", (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON() as { path: string; projectRoot?: string; favorite: boolean };
      patches.push(body);
      const others = favorites.filter((file) => file.path !== body.path);
      favorites.splice(0, favorites.length, ...(body.favorite ? [{ path: body.path, projectRoot: body.projectRoot ?? "", favoritedAt: Date.now() }, ...others] : others));
    }
    return route.fulfill({ json: { files: favorites } });
  });
  return patches;
}

async function twoProjects(page: Page, testInfo: { project: { name: string } }) {
  const projectA = mkdtempSync(join(tmpdir(), `pi-web-e2e-files-a-${testInfo.project.name}-`));
  const projectB = mkdtempSync(join(tmpdir(), `pi-web-e2e-files-b-${testInfo.project.name}-`));
  writeFileSync(join(projectA, "alpha.txt"), "alpha\n");
  writeFileSync(join(projectA, "beta.txt"), "beta\n");
  mkdirSync(join(projectB, "docs"));
  writeFileSync(join(projectB, "docs", "deep-target.md"), "# target\n");
  await page.request.post("/api/cwd/validate", { data: { cwd: projectA } });
  await page.request.post("/api/cwd/validate", { data: { cwd: projectB } });
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  // One session per project seeds both into the rail; A's newer one makes it active.
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [
    { id: "session-a", path: "/tmp/pi-web-e2e/files-a.jsonl", cwd: projectA, projectRoot: projectA,
      created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 1, firstMessage: "test a" },
    { id: "session-b", path: "/tmp/pi-web-e2e/files-b.jsonl", cwd: projectB, projectRoot: projectB,
      created: "2026-08-02T00:00:00.000Z", modified: "2026-08-02T00:00:00.000Z", messageCount: 1, firstMessage: "test b" },
  ], runningSessionIds: [] } }));
  return { projectA, projectB };
}

test("stars and reopens files from the Explorer, and lists recent ones", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "desktop Explorer context menu test");
  const patches = await mockFavoriteFiles(page);
  const { projectA } = await twoProjects(page, testInfo);
  await page.goto("/");
  await expect(page.getByRole("searchbox", { name: "Search Pi sessions" })).toBeVisible();
  await page.getByRole("button", { name: "Show file panel" }).click();

  const alpha = page.locator(`[data-file-path="${join(projectA, "alpha.txt")}"]`);
  await alpha.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add to favorites" }).click();
  const starred = page.getByRole("region", { name: "Starred files" });
  await expect(starred.getByRole("button", { name: "alpha.txt", exact: true })).toBeVisible();
  expect(patches).toEqual([{ path: join(projectA, "alpha.txt"), projectRoot: projectA, favoritedAt: expect.any(Number), favorite: true }]);

  // Opening a file lists it under Recent; a starred one stays only under Starred.
  await page.locator(`[data-file-path="${join(projectA, "beta.txt")}"]`).click();
  await expect(page.getByRole("tab", { name: "beta.txt" })).toBeVisible();
  const recent = page.getByRole("region", { name: "Recent files" });
  await expect(recent.getByRole("button", { name: "beta.txt", exact: true })).toBeVisible();
  await alpha.click();
  await expect(recent.getByRole("button", { name: "alpha.txt", exact: true })).toHaveCount(0);

  // The file viewer's star follows the same list.
  await expect(page.getByRole("button", { name: "Remove file from favorites" })).toBeVisible();
  await starred.getByRole("button", { name: "Remove alpha.txt from favorites" }).click();
  await expect(starred).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add file to favorites" })).toBeVisible();
  expect(patches.at(-1)).toEqual({ path: join(projectA, "alpha.txt"), favorite: false });
});

test("the quick switcher finds files in every open project and opens them there", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "desktop quick switcher test");
  await mockFavoriteFiles(page);
  const { projectB } = await twoProjects(page, testInfo);
  await page.goto("/");
  await expect(page.getByRole("searchbox", { name: "Search Pi sessions" })).toBeVisible();
  const projectRail = page.getByRole("navigation", { name: "Project workspaces" });
  await expect(projectRail.locator(".project-rail-select").filter({ hasText: "files-a" })).toHaveAttribute("aria-current", "page");

  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("textbox", { name: "Quick switcher search" }).fill("deep-tar");
  const option = page.getByRole("option").filter({ hasText: "deep-target.md" });
  await expect(option).toContainText("docs/deep-target.md");
  await option.click();

  await expect(projectRail.locator(".project-rail-select").filter({ hasText: "files-b" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("tab", { name: "deep-target.md" })).toBeVisible();

  // Opened files come back as recent files of their project.
  await page.keyboard.press("ControlOrMeta+k");
  const recentOption = page.getByRole("option").filter({ hasText: "deep-target.md" });
  await expect(recentOption).toContainText(join("docs", "deep-target.md"));
  await page.keyboard.press("Escape");
  const stored = await page.evaluate(() => localStorage.getItem("pi-web:recent-files:v1"));
  expect(JSON.parse(stored ?? "[]")).toEqual([{ path: join(projectB, "docs", "deep-target.md"), projectRoot: projectB, openedAt: expect.any(Number) }]);
});
