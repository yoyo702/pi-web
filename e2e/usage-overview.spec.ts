import { expect, test, type Page } from "./support/test";

// The usage report is mocked: no session files are read.
const HERE = "/tmp/pi-web-e2e";
const OTHER = "/tmp/pi-web-e2e-usage-other";
const tokens = (input: number, output = 0, cacheRead = 0) => ({ input, output, cacheRead, cacheWrite: 0 });

function report(hours: number) {
  const scale = hours === 24 ? 1 : 3;
  const now = Date.now();
  return {
    since: now - hours * 3_600_000,
    hours: [{ hour: Math.floor(now / 3_600_000) * 3_600_000, activeMs: 125 * 60_000 * scale, tokens: 1_200_000 * scale, cost: 0.4 }],
    totals: { sessions: 3, activeMs: 125 * 60_000 * scale, tokens: tokens(1_000_000 * scale, 200_000 * scale), cost: 0.4 },
    providers: {
      pi: { sessions: 1, activeMs: 5 * 60_000, tokens: tokens(12_000), cost: 0.4 },
      claude: { sessions: 2, activeMs: 120 * 60_000, tokens: tokens(988_000, 200_000), cost: 0 },
      codex: { sessions: 0, activeMs: 0, tokens: tokens(0), cost: 0 },
    },
    projects: [
      { projectRoot: OTHER, cwd: OTHER, sessions: 2, activeMs: 120 * 60_000, tokens: tokens(988_000, 200_000), cost: 0 },
      { projectRoot: HERE, cwd: HERE, sessions: 1, activeMs: 5 * 60_000, tokens: tokens(12_000), cost: 0.4 },
    ],
    sessions: [
      { provider: "claude", id: "claude-1", path: `${OTHER}/c.jsonl`, cwd: OTHER, projectRoot: OTHER, title: "Refactor the parser", activeMs: 120 * 60_000, tokens: tokens(988_000, 200_000), cost: 0, lastActive: Date.now() },
      { provider: "pi", id: "pi-session", path: `${HERE}/session.jsonl`, cwd: HERE, projectRoot: HERE, title: "test", activeMs: 5 * 60_000, tokens: tokens(12_000), cost: 0.4, lastActive: Date.now() },
    ],
  };
}

async function mockWorkspace(page: Page, requests: string[]) {
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [{
    id: "pi-session", path: `${HERE}/session.jsonl`, cwd: HERE, projectRoot: HERE,
    created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 1, firstMessage: "test",
  }], runningSessionIds: [] } }));
  await page.route("**/api/cwd/validate", async (route) => {
    const { cwd } = route.request().postDataJSON() as { cwd: string };
    await route.fulfill({ json: { success: true, cwd } });
  });
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/usage?*", (route) => {
    const hours = Number(new URL(route.request().url()).searchParams.get("hours"));
    requests.push(String(hours));
    return route.fulfill({ json: report(hours) });
  });
}

test("shows run time and tokens per CLI, project and session, and remembers the period", async ({ page }) => {
  const requests: string[] = [];
  await mockWorkspace(page, requests);
  await page.goto("/");
  await expect(page.getByRole("searchbox", { name: "Search Pi sessions" })).toBeAttached();

  const openActivity = () => page.locator('.center-workspace, .project-mobile-switcher, [aria-label="Mobile workspace header"]').getByRole("button", { name: "Workspace activity" }).click();
  await openActivity();
  const usage = page.getByRole("dialog", { name: "Workspace activity" }).getByRole("region", { name: "Usage" });
  // Collapsed at first: nothing is read.
  await expect(usage.getByRole("button", { name: "Usage" })).toHaveAttribute("aria-expanded", "false");
  expect(requests).toEqual([]);

  await usage.getByRole("button", { name: "Usage" }).click();
  await expect(usage.getByTestId("usage-total")).toHaveText("2h 5m · 1.2M tokens · $0.40 · 3 sessions");
  // One bar per hour; this hour has all the tokens.
  const perHour = usage.getByRole("list", { name: "Tokens per hour" }).getByRole("listitem");
  await expect(perHour).toHaveCount(25);
  await expect(perHour.last()).toHaveAttribute("aria-label", / · 1\.2M tokens · 2h 5m · \$0\.40$/);
  // Tapping or focusing a bar shows its numbers under the chart.
  await perHour.last().click();
  await expect(usage.getByTestId("usage-chart-caption")).toHaveText(/ · 1\.2M tokens · 2h 5m · \$0\.40$/);
  await expect(usage.getByRole("list", { name: "Usage by CLI" }).getByRole("listitem")).toHaveText(["Pi: 5m · 12k tokens · $0.40", "Claude: 2h 0m · 1.2M tokens · Cost unavailable"]);
  await expect(usage.getByRole("group", { name: "Usage by project" }).getByRole("button")).toHaveText([/^pi-web-e2e-usage-other/, /^pi-web-e2e/]);
  await expect(usage.getByRole("button", { name: "Refactor the parser · Claude · pi-web-e2e-usage-other · 2h 0m · 1.2M tokens" })).toBeVisible();

  await usage.getByRole("button", { name: "7 days" }).click();
  await expect(usage.getByTestId("usage-total")).toHaveText("6h 15m · 3.6M tokens · $0.40 · 3 sessions");
  const perDay = usage.getByRole("list", { name: "Tokens per day" }).getByRole("listitem");
  await expect(perDay).toHaveCount(8);
  await expect(perDay.last()).toHaveAttribute("aria-label", / · 3\.6M tokens · 6h 15m · \$0\.40$/);
  // (Dev mode's strict effects may send a request twice.)
  expect([...new Set(requests)]).toEqual(["24", "168"]);

  // Expanded and the period are remembered.
  await page.getByRole("button", { name: "Close workspace activity" }).click();
  await openActivity();
  await expect(usage.getByRole("button", { name: "7 days" })).toHaveAttribute("aria-pressed", "true");
  await expect(usage.getByTestId("usage-total")).toHaveText(/^6h 15m/);
  expect(requests.at(-1)).toBe("168");

  // A project row opens that project, reopening it if it is closed.
  await usage.getByRole("group", { name: "Usage by project" }).getByRole("button", { name: /^pi-web-e2e-usage-other/ }).click();
  await expect(page.getByRole("dialog", { name: "Workspace activity" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: `Copy project path: ${OTHER}` })).toBeAttached();
});
