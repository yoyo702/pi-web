import { expect, test, type Page } from "./support/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

// The overview reads real, disposable Git repositories in temp folders.

function makeRepo(prefix: string) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git("add", ".");
  git("-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", "init");
  return repo;
}

async function twoRepos(page: Page, testInfo: { project: { name: string } }) {
  const clean = makeRepo(`pi-web-e2e-git-clean-${testInfo.project.name}-`);
  const dirty = makeRepo(`pi-web-e2e-git-dirty-${testInfo.project.name}-`);
  writeFileSync(join(dirty, "a.txt"), "changed\n");
  writeFileSync(join(dirty, "new.txt"), "new\n");
  await page.request.post("/api/cwd/validate", { data: { cwd: clean } });
  await page.request.post("/api/cwd/validate", { data: { cwd: dirty } });
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  // The clean repo's newer session makes it the active project.
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [
    { id: "session-clean", path: "/tmp/pi-web-e2e/git-clean.jsonl", cwd: clean, projectRoot: clean,
      created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 1, firstMessage: "clean" },
    { id: "session-dirty", path: "/tmp/pi-web-e2e/git-dirty.jsonl", cwd: dirty, projectRoot: dirty,
      created: "2026-08-02T00:00:00.000Z", modified: "2026-08-02T00:00:00.000Z", messageCount: 1, firstMessage: "dirty" },
  ], runningSessionIds: [] } }));
  return { clean, dirty };
}

test("lists the Git state of every open project, changes first, and opens Git Review in another project", async ({ page }, testInfo) => {
  const { clean, dirty } = await twoRepos(page, testInfo);
  await page.goto("/");
  await expect(page.getByRole("searchbox", { name: "Search Pi sessions" })).toBeAttached();

  await page.locator('.center-workspace, .project-mobile-switcher, [aria-label="Mobile workspace header"]').getByRole("button", { name: "Workspace activity" }).click();
  const overview = page.getByRole("dialog", { name: "Workspace activity" }).getByRole("region", { name: "Git overview" });
  const rows = overview.getByRole("button", { name: / · main · / });
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAccessibleName(`${basename(dirty)} · main · 1 tracked file with uncommitted changes, 1 untracked file, This branch is not tracking a remote branch`);
  await expect(rows.nth(1)).toHaveAccessibleName(`${basename(clean)} · main · This branch is not tracking a remote branch`);

  // Git Review opens in the other project once it is active.
  await rows.nth(0).click();
  await expect(page.getByRole("dialog", { name: "Workspace activity" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: `Copy project path: ${dirty}` })).toBeAttached();
  await expect(page.getByRole("tab", { name: "Git Review" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".right-panel-container").getByRole("button", { name: "? new.txt" })).toBeVisible();
});

test("a project folder holding several repositories lists each one and opens Git Review on it", async ({ page, isMobile }, testInfo) => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), `pi-web-e2e-git-folder-${testInfo.project.name}-`)));
  for (const name of ["api", "web"]) renameSync(makeRepo(`pi-web-e2e-git-nested-${name}-`), join(folder, name));
  mkdirSync(join(folder, "docs"));
  writeFileSync(join(folder, "web", "new.txt"), "new\n");
  await page.request.post("/api/cwd/validate", { data: { cwd: folder } });
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [
    { id: "session-folder", path: "/tmp/pi-web-e2e/git-folder.jsonl", cwd: folder, projectRoot: folder,
      created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 1, firstMessage: "folder" },
  ], runningSessionIds: [] } }));
  await page.goto("/");
  await expect(page.getByRole("searchbox", { name: "Search Pi sessions" })).toBeAttached();

  await page.locator('.center-workspace, .project-mobile-switcher, [aria-label="Mobile workspace header"]').getByRole("button", { name: "Workspace activity" }).click();
  const overview = page.getByRole("dialog", { name: "Workspace activity" }).getByRole("region", { name: "Git overview" });
  const rows = overview.getByRole("button", { name: / · main · / });
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAccessibleName(`${basename(folder)} / web · main · 1 untracked file, This branch is not tracking a remote branch`);
  await expect(rows.nth(1)).toHaveAccessibleName(`${basename(folder)} / api · main · This branch is not tracking a remote branch`);

  await rows.nth(0).click();
  await expect(page.getByRole("tab", { name: "Git Review" })).toHaveAttribute("aria-selected", "true");
  const panel = page.locator(".right-panel-container");
  await expect(panel.getByRole("combobox", { name: "Git repository" })).toHaveValue(join(folder, "web"));
  await expect(panel.getByRole("button", { name: "? new.txt" })).toBeVisible();

  // With Git Review already open, picking the other repository switches it (on phones Git Review covers the center).
  if (isMobile) return;
  await page.locator('.center-workspace, .project-mobile-switcher, [aria-label="Mobile workspace header"]').getByRole("button", { name: "Workspace activity" }).click();
  await rows.nth(1).click();
  await expect(panel.getByRole("combobox", { name: "Git repository" })).toHaveValue(join(folder, "api"));
  await expect(panel.getByRole("button", { name: "? new.txt" })).toHaveCount(0);
});
