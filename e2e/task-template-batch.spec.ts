import { expect, test, type Page } from "@playwright/test";

// Everything is mocked: templates, Git state and terminal launches (nothing is started).
const HERE = "/tmp/pi-web-e2e";
const OTHER = "/tmp/pi-web-e2e-other";

async function mockWorkspace(page: Page, launches: Record<string, unknown>[]) {
  await page.addInitScript(({ here, other }) => {
    if (localStorage.getItem("pi-web:e2e-seeded")) return;
    localStorage.setItem("pi-web:e2e-seeded", "1");
    localStorage.setItem("pi-web:project-workspaces:v1", JSON.stringify({ activeId: here, workspaces: [
      { id: here, projectRoot: here, cwd: here, label: "pi-web-e2e", sessionId: "pi-session", lastActive: 2 },
      { id: other, projectRoot: other, cwd: other, label: "pi-web-e2e-other", sessionId: null, lastActive: 1 },
    ] }));
    localStorage.setItem("pi-web:recent-files:v1", JSON.stringify([{ path: `${here}/src/app.ts`, projectRoot: here, openedAt: 1 }]));
  }, { here: HERE, other: OTHER });
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [{
    id: "pi-session", path: `${HERE}/session.jsonl`, cwd: HERE, projectRoot: HERE,
    created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 1, firstMessage: "test",
  }], runningSessionIds: [] } }));
  await page.route("**/api/cwd/validate", (route) => route.fulfill({ json: { success: true, cwd: HERE } }));
  await page.route("**/api/terminals?*", (route) => route.fulfill({ json: { cwd: HERE, terminals: [], stats: null } }));
  await page.route("**/api/agent/running/events", (route) => route.fulfill({
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
    body: [{ type: "running", runningSessionIds: [] }, { type: "terminals", terminals: [], limits: { running: 20, records: 100 } }, { type: "codex_runtimes", runtimes: [] }]
      .map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
  }));
  await page.route("**/api/project-scripts?*", (route) => route.fulfill({ json: { scripts: [], runner: "npm" } }));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/task-templates?*", (route) => route.fulfill({ json: { templates: [{
    id: "t1", name: "Review {{branch}}", provider: "claude", permissionMode: "plan", model: null,
    initialPrompt: "Look at {{file}} in {{project}} on {{date}}", webSearch: false, cwd: null,
    createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z",
  }] } }));
  await page.route("**/api/git/overview", (route) => {
    const { cwds } = route.request().postDataJSON() as { cwds: string[] };
    return route.fulfill({ json: { repositories: cwds.map((cwd) => ({
      cwd, isGitRepository: cwd === HERE, branch: cwd === HERE ? "main" : null, upstream: null, ahead: null, behind: null, changed: 0, untracked: 0, conflicted: 0,
    })) } });
  });
  await page.route("**/api/terminals", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON() as Record<string, unknown>;
    launches.push(body);
    return route.fulfill({ status: 201, json: { terminal: {
      id: `batch-term-${launches.length}`, provider: body.provider, cwd: body.cwd, state: "running", createdAt: new Date().toISOString(),
      launchMode: "new", permissionMode: body.permissionMode, title: body.title,
    } } });
  });
}

test("fills template variables per project and starts a template in several projects", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "desktop agent sidebar test");
  const launches: Record<string, unknown>[] = [];
  await mockWorkspace(page, launches);
  await page.goto("/");
  const today = await page.evaluate(() => { const now = new Date(); return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`; });

  await page.getByRole("navigation", { name: "Sidebar modules" }).getByRole("button", { name: "Agents" }).click();
  await page.locator("button[aria-expanded]").filter({ hasText: "Templates" }).click();
  const trigger = page.getByRole("button", { name: "Manage Review {{branch}}" });
  await trigger.hover();
  await trigger.click();
  await page.getByRole("menuitem", { name: "Run in projects…" }).click();

  const dialog = page.getByRole("dialog", { name: "Run template in projects" });
  await expect(dialog).toContainText("Filled in per project: {{branch}}, {{file}}, {{project}}, {{date}}.");
  await expect(dialog.getByRole("checkbox", { name: "pi-web-e2e · current" })).toBeChecked();
  await dialog.getByRole("checkbox", { name: "pi-web-e2e-other" }).check();
  await dialog.getByRole("button", { name: "Run in 2 projects" }).click();

  const results = dialog.getByRole("list", { name: "Results" });
  await expect(results.getByRole("listitem")).toHaveCount(2);
  await expect(results.getByRole("listitem").nth(0)).toContainText("Started");
  await expect(results.getByRole("listitem").nth(1)).toContainText("Cannot fill {{branch}}, {{file}} in pi-web-e2e-other: not on a Git branch; no file opened in this project yet");
  expect(launches).toEqual([{ provider: "claude", cwd: HERE, permissionMode: "plan", launchMode: "new", noAltScreen: false, initialPrompt: `Look at src/app.ts in pi-web-e2e on ${today}`, webSearch: false, title: "Review main" }]);
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("tab", { name: /Review main/ }).first()).toBeVisible();

  // A plain click fills in the same values for the current project.
  await page.getByRole("button", { name: /^A Review \{\{branch\}\}/ }).click();
  await expect.poll(() => launches.length).toBe(2);
  expect(launches[1]).toMatchObject({ cwd: HERE, title: "Review main", initialPrompt: `Look at src/app.ts in pi-web-e2e on ${today}` });
});
