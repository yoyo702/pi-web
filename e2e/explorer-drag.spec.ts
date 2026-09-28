import { expect, test, type Page } from "@playwright/test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Moves and copies run against a real, disposable project folder.

async function project(page: Page, testInfo: { project: { name: string } }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `pi-web-e2e-drag-${testInfo.project.name}-`)));
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "docs"));
  mkdirSync(join(root, "spare"));
  writeFileSync(join(root, "a.txt"), "a\n");
  writeFileSync(join(root, "src", "b.txt"), "b\n");
  writeFileSync(join(root, "docs", "b.txt"), "other b\n");
  await page.request.post("/api/cwd/validate", { data: { cwd: root } });
  await page.route("**/api/favorites/files", (route) => route.fulfill({ json: { files: [] } }));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [
    { id: "session-drag", path: "/tmp/pi-web-e2e/drag.jsonl", cwd: root, projectRoot: root,
      created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 1, firstMessage: "drag" },
  ], runningSessionIds: [] } }));
  return root;
}

test("drags Explorer entries into folders to move them, with Alt to copy, and refuses to overwrite", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "touch screens have no drag and drop in the Explorer");
  const root = await project(page, testInfo);
  await page.goto("/");
  await expect(page.getByRole("searchbox", { name: "Search Pi sessions" })).toBeVisible();
  await page.getByRole("button", { name: "Show file panel" }).click();
  const row = (path: string) => page.locator(`[data-file-path="${join(root, path)}"]`);
  const tree = page.getByRole("tree", { name: "Workspace files" });

  // Move a file into a folder.
  await row("a.txt").dragTo(row("src"));
  await expect.poll(() => existsSync(join(root, "src", "a.txt"))).toBe(true);
  expect(existsSync(join(root, "a.txt"))).toBe(false);
  await row("src").click();
  await expect(row("src/a.txt")).toBeVisible();

  // Alt copies; the source stays.
  await page.keyboard.down("Alt");
  await row("src/a.txt").dragTo(row("docs"));
  await page.keyboard.up("Alt");
  await expect.poll(() => existsSync(join(root, "docs", "a.txt"))).toBe(true);
  expect(existsSync(join(root, "src", "a.txt"))).toBe(true);

  // A file of the same name is never replaced.
  await row("src/b.txt").dragTo(row("docs"));
  await expect(page.getByRole("alert").filter({ hasText: "A file with that name already exists" })).toBeVisible();
  expect(readFileSync(join(root, "docs", "b.txt"), "utf8")).toBe("other b\n");
  expect(existsSync(join(root, "src", "b.txt"))).toBe(true);

  // Empty space below the tree is the project root.
  const box = await tree.boundingBox();
  await row("src/b.txt").dragTo(tree, { targetPosition: { x: 20, y: box!.height - 8 } });
  await expect.poll(() => existsSync(join(root, "b.txt"))).toBe(true);
  await expect(row("b.txt")).toBeVisible();

  // A folder is never a drop target inside itself; other folders light up.
  const moveTo = async (path: string) => {
    const box = await row(path).boundingBox();
    await page.mouse.move(box!.x + 40, box!.y + 12, { steps: 5 });
    // Emulated drags can skip dragover on the last step of a move; nudge once more.
    await page.mouse.move(box!.x + 41, box!.y + 12);
  };
  await row("src").hover();
  await page.mouse.down();
  await moveTo("src/a.txt");
  await expect(page.locator("[data-drop-target]")).toHaveCount(0);
  await moveTo("docs");
  await expect(page.locator("[data-drop-target]")).toHaveAttribute("data-file-path", join(root, "docs"));
  await page.mouse.up();
  await expect.poll(() => existsSync(join(root, "docs", "src", "a.txt"))).toBe(true);
  await expect(page.locator("[data-drop-target]")).toHaveCount(0);

  // The "empty" line of an open empty folder belongs to that folder, not the root.
  await row("spare").click();
  const emptyBox = await tree.getByText("empty", { exact: true }).boundingBox();
  await row("b.txt").hover();
  await page.mouse.down();
  await page.mouse.move(emptyBox!.x + 20, emptyBox!.y + 10, { steps: 5 });
  await page.mouse.move(emptyBox!.x + 21, emptyBox!.y + 10);
  await expect(page.locator("[data-drop-target]")).toHaveAttribute("data-file-path", join(root, "spare"));
  await page.mouse.up();
  await expect.poll(() => existsSync(join(root, "spare", "b.txt"))).toBe(true);
});

test("never replaces an existing entry when moving, copying or renaming", async ({ page }, testInfo) => {
  const root = await project(page, testInfo);
  const post = (data: Record<string, string>) => page.request.post("/api/workspace-files", { data: { cwd: root, ...data } });
  writeFileSync(join(root, "src", "c.txt"), "c\n");

  expect((await post({ action: "rename", path: "src/b.txt", name: "c.txt" })).status()).toBe(409);
  expect(readFileSync(join(root, "src", "c.txt"), "utf8")).toBe("c\n");
  // A hard link is another name for the same file, not the file itself.
  linkSync(join(root, "a.txt"), join(root, "docs", "a.txt"));
  expect((await post({ action: "move", path: "a.txt", destination: "docs" })).status()).toBe(409);
  expect(existsSync(join(root, "a.txt"))).toBe(true);
  // Copying a folder onto one of the same name would merge them.
  mkdirSync(join(root, "docs", "src"));
  expect((await post({ action: "copy", path: "src", destination: "docs" })).status()).toBe(409);
  expect(existsSync(join(root, "docs", "src", "b.txt"))).toBe(false);
});
