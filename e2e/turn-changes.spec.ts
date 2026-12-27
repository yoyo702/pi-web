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

test("the revert API compiles and validates a real request without starting a session", async ({ request }) => {
  const response = await request.get("/api/sessions/revert-route-check/changes/revert");
  expect(response.status()).toBe(400);
  expect(await response.json()).toEqual({ error: "A reply entryId and file path are required" });
});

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
  await page.getByRole("button", { name: "Add to chat", exact: true }).click();
  const outputs = page.getByRole("dialog");
  await outputs.getByText("Conversation outputs").click();
  await expect(outputs.locator(".chat-output").getByText("src/parser.ts")).toBeVisible();
  await outputs.getByRole("button", { name: "Close", exact: true }).click();
  // A weak connection can still serve the patch while new JS chunks fail.
  const chunks = /\/_next\/static\/chunks\/.*\.js(?:\?.*)?$/;
  await page.route(chunks, route => route.abort("connectionfailed"));
  await changes.getByRole("button", { name: /View recorded changes/ }).click();
  const panel = page.getByRole("region", { name: "Recorded turn changes" });
  await expect(panel).toBeVisible({ timeout: 15_000 });
  await expect(panel).toContainText("saved value");
  await expect(panel).toContainText("old value");
  await expect(panel.getByRole("button", { name: "Open current file" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Revert file", exact: true })).toBeDisabled();
  await expect(panel).toContainText("These saved changes remain read-only");
  expect(reads[0].searchParams.get("entryId")).toBe("tip");
  expect(reads[0].searchParams.get("path")).toBe(`${session.cwd}/src/parser.ts`);
  expect(gitReads).toBe(0);
  if (!isMobile) await expect(page.getByRole("button", { name: "More controls", exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("turn-diff.png") });
  await page.unroute(chunks);
  await page.reload();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("saved value");
  expect(reads.length).toBeGreaterThan(1);
  await panel.getByText("Batch review").click();
  await panel.getByRole("button", { name:"Quote added line 2" }).click();
  await panel.getByLabel("Line comment").fill("Check saved parser");
  await panel.getByText("Save comment").click();
  await panel.getByLabel("Status 1").selectOption("Needs verification");
  await panel.getByText("Close review").click();
  await panel.getByText("Batch review").click();
  await expect(panel.getByLabel("Status 1")).toHaveValue("Needs verification");
  await panel.getByLabel(/Check saved parser/).check();
  await panel.getByText("Add 1 to draft").click();
  await expect(page.locator(".pi-chat textarea:visible").first()).toHaveValue(/Check saved parser/);
  if (isMobile) await changes.getByRole("button", { name: /View recorded changes/ }).click();
  else await panel.getByText("Close review").click();
  await panel.getByRole("button", { name: "Quote added line 2" }).click();
  await expect(page.locator(".pi-chat textarea:visible").first()).toHaveValue(/parser.ts.*tip.*after line 2[\s\S]*saved value/);
  if (!isMobile) await expect(page.getByRole("tab", { name: "Changes: parser.ts", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("a running reply does not present its partial edits as a completed turn", async ({ page }) => {
  await mockRunningSession(page, undefined, { busy: true, messages, entryIds: ["u", "a", "r", "bad-call", "bad-result", "tip"] });
  await expect(page.getByRole("region", { name: "Changes in this turn" })).toHaveCount(0);
});

test("reverting a recorded file requires confirmation, shows its backup and preserves the historical diff", async ({ page }, testInfo) => {
  const path = `${session.cwd}/src/parser.ts`, expectedHash = "a".repeat(64);
  await page.route(`**/api/sessions/${session.id}/changes?*`, (route) => route.fulfill({ json: { file: { path, kind: "modified", additions: 1, deletions: 1, edits: [{ toolCallId: "change-parser", patch, checkpointId: "11111111-1111-4111-8111-111111111111" }] }, truncated: false } }));
  let posts = 0;
  await page.route(`**/api/sessions/${session.id}/changes/revert*`, (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { status: "ready", expectedHash, removesFile: false } });
    posts++;
    expect(route.request().postDataJSON()).toEqual({ entryId: "tip", path, expectedHash });
    return route.fulfill({ json: { status: "reverted", backupPath: "/private/change-checkpoints/backup.bak" } });
  });
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false, messages, entryIds: ["u", "a", "r", "bad-call", "bad-result", "tip"] });
  await page.getByRole("button", { name: /View recorded changes/ }).click();
  const panel = page.getByRole("region", { name: "Recorded turn changes" });
  const revert = panel.getByRole("button", { name: "Revert file", exact: true });
  await expect(revert).toBeEnabled();
  await revert.click();
  const dialog = page.getByRole("dialog", { name: "Revert this file?" });
  await expect(dialog).toContainText(path);
  expect(posts).toBe(0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(posts).toBe(0);
  await revert.click();
  await page.screenshot({ path: testInfo.outputPath("revert-confirm.png") });
  await dialog.getByRole("button", { name: "Revert file", exact: true }).click();
  await expect(panel).toContainText("File reverted");
  await expect(revert).toBeDisabled();
  await expect(panel.getByRole("button", { name: "Copy backup path" })).toBeVisible();
  await expect(panel).toContainText("saved value");
  await expect(panel).toContainText("old value");
  expect(posts).toBe(1);
  expect(agentPosts.filter((body) => body.type === "prompt")).toHaveLength(0);
  await page.screenshot({ path: testInfo.outputPath("revert-complete.png") });
});

test("a file changed after preview shows a conflict and rechecking never retries the mutation", async ({ page }) => {
  const path = `${session.cwd}/src/parser.ts`;
  await page.route(`**/api/sessions/${session.id}/changes?*`, (route) => route.fulfill({ json: { file: { path, kind: "modified", additions: 1, deletions: 1, edits: [{ toolCallId: "change-parser", patch, checkpointId: "11111111-1111-4111-8111-111111111111" }] }, truncated: false } }));
  let posts = 0, reads = 0;
  await page.route(`**/api/sessions/${session.id}/changes/revert*`, (route) => {
    if (route.request().method() === "GET") {
      reads++;
      return route.fulfill({ json: posts ? { status: "conflict", reason: "This file changed after the recorded edits." } : { status: "ready", expectedHash: "a".repeat(64) } });
    }
    posts++;
    return route.fulfill({ status: 409, json: { error: "This file changed after the recorded edits." } });
  });
  await mockRunningSession(page, undefined, { busy: false, messages, entryIds: ["u", "a", "r", "bad-call", "bad-result", "tip"] });
  await page.getByRole("button", { name: /View recorded changes/ }).click();
  const panel = page.getByRole("region", { name: "Recorded turn changes" });
  await panel.getByRole("button", { name: "Revert file", exact: true }).click();
  await page.getByRole("dialog", { name: "Revert this file?" }).getByRole("button", { name: "Revert file", exact: true }).click();
  await expect(panel).toContainText("This file changed after the recorded edits.");
  const before = reads;
  await panel.getByRole("button", { name: "Check again" }).click();
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(panel).toContainText("This file changed after the recorded edits.");
  expect(posts).toBe(1);
});
