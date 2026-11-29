import { expect, test } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";

const patch = "--- a/src/parser.ts\n+++ b/src/parser.ts\n@@ -1,2 +1,2 @@\n keep\n-old value\n+saved value\n";
const messages = [
  { role: "user", content: "Update parser", timestamp: 1 },
  { role: "assistant", content: [{ type: "toolCall", toolCallId: "change-parser", toolName: "edit", input: { path: "src/parser.ts" } }], timestamp: 2 },
  { role: "toolResult", toolCallId: "change-parser", toolName: "edit", content: [{ type: "text", text: "Edited parser" }], details: { patch }, timestamp: 3 },
  { role: "assistant", content: [{ type: "toolCall", toolCallId: "failed-write", toolName: "write", input: { path: "failed.ts", content: "failed" } }], timestamp: 4 },
  { role: "toolResult", toolCallId: "failed-write", toolName: "write", content: [{ type: "text", text: "Write refused" }], isError: true, timestamp: 5 },
  { role: "assistant", content: [{ type: "text", text: "Working on it" }], stopReason: "stop", timestamp: 6 },
];

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
});

test("a finished reply opens its recorded patch in the side panel and survives reload", async ({ page, isMobile }, testInfo) => {
  const reads: URL[] = [];
  let gitReads = 0;
  await page.route("**/api/git/diff?*", (route) => { gitReads++; return route.fulfill({ json: { patch: "unrelated working tree diff" } }); });
  await page.route(`**/api/sessions/${session.id}/changes?*`, (route) => {
    reads.push(new URL(route.request().url()));
    return route.fulfill({ json: { file: { path: `${session.cwd}/src/parser.ts`, kind: "modified", additions: 1, deletions: 1, edits: [{ toolCallId: "change-parser", patch }] }, truncated: false } });
  });
  await mockRunningSession(page, undefined, { busy: false, messages, entryIds: ["u", "a", "r", "bad-call", "bad-result", "tip"] });
  const changes = page.getByRole("region", { name: "Changes in this turn" });
  await expect(changes).toBeVisible();
  await expect(changes).toContainText("1 file · 1 edit");
  await expect(changes).not.toContainText("failed.ts");
  await page.screenshot({ path: testInfo.outputPath("turn-summary.png") });
  await changes.getByRole("button", { name: /View recorded changes/ }).click();
  const panel = page.getByRole("region", { name: "Recorded turn changes" });
  await expect(panel).toBeVisible({ timeout: 15_000 });
  await expect(panel).toContainText("saved value");
  await expect(panel).toContainText("old value");
  await expect(panel.getByRole("button", { name: "Open current file" })).toBeVisible();
  expect(reads[0].searchParams.get("entryId")).toBe("tip");
  expect(reads[0].searchParams.get("path")).toBe(`${session.cwd}/src/parser.ts`);
  expect(gitReads).toBe(0);
  if (!isMobile) await expect(page.getByRole("button", { name: "More controls", exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("turn-diff.png") });
  await page.reload();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("saved value");
  expect(reads.length).toBeGreaterThan(1);
  if (!isMobile) await expect(page.getByRole("tab", { name: "Changes: parser.ts", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("a running reply does not present its partial edits as a completed turn", async ({ page }) => {
  await mockRunningSession(page, undefined, { busy: true, messages, entryIds: ["u", "a", "r", "bad-call", "bad-result", "tip"] });
  await expect(page.getByRole("region", { name: "Changes in this turn" })).toHaveCount(0);
});
