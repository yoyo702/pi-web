import { expect, test, type Page } from "@playwright/test";

// Message search is mocked: no session files are read.
const HERE = "/tmp/pi-web-e2e";
const OTHER = "/tmp/pi-web-e2e-message-search-other";

async function mockWorkspace(page: Page, queries: string[]) {
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [{
    id: "pi-session", path: `${HERE}/session.jsonl`, cwd: HERE, projectRoot: HERE,
    created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 1, firstMessage: "parser notes",
  }], runningSessionIds: [] } }));
  await page.route("**/api/cwd/validate", async (route) => {
    const { cwd } = route.request().postDataJSON() as { cwd: string };
    await route.fulfill({ json: { success: true, cwd } });
  });
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/message-search?*", (route) => {
    const query = new URL(route.request().url()).searchParams.get("q") ?? "";
    queries.push(query);
    const snippet = "…so the Parser fails on nested lists";
    return route.fulfill({ json: { truncated: true, results: [
      { provider: "claude", id: "claude-1", path: `${OTHER}/c.jsonl`, cwd: OTHER, projectRoot: OTHER, title: "Refactor the build", lastActive: Date.now(), matches: 3, snippet, match: { start: snippet.indexOf("Parser"), length: 6 }, role: "assistant" },
      // Already listed by its title: not repeated.
      { provider: "pi", id: "pi-session", path: `${HERE}/session.jsonl`, cwd: HERE, projectRoot: HERE, title: "parser notes", lastActive: Date.now(), matches: 1, snippet: "parser notes", match: { start: 0, length: 6 }, role: "user" },
    ] } });
  });
}

test("finds conversations by their messages and opens them", async ({ page }) => {
  const queries: string[] = [];
  await mockWorkspace(page, queries);
  await page.goto("/");
  await expect(page.getByRole("searchbox", { name: "Search Pi sessions" })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  const dialog = page.getByRole("dialog", { name: "Quick switcher" });
  const input = dialog.getByRole("textbox", { name: "Quick switcher search" });

  // Two ASCII characters are too few to search messages.
  await input.fill("pa");
  await expect(dialog.getByRole("option").filter({ hasText: "parser notes" })).toBeVisible();
  await page.waitForTimeout(500);
  expect(queries).toEqual([]);

  await input.fill("parser");
  const found = dialog.getByRole("option").filter({ has: page.getByTestId("message-snippet") });
  await expect(found).toHaveCount(1);
  await expect(found).toContainText("Refactor the build");
  await expect(found.getByTestId("message-snippet")).toHaveText("Reply: …so the Parser fails on nested lists");
  await expect(found.locator("mark")).toHaveText("Parser");
  await expect(found.getByTestId("message-snippet")).toHaveAttribute("title", "3 matching messages");
  await expect(dialog.getByRole("status")).toHaveText(/^Only the newest matching sessions are shown/);
  expect([...new Set(queries)]).toEqual(["parser"]);

  // It opens in its project, reopening it.
  await found.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: `Copy project path: ${OTHER}` })).toBeAttached();
});
