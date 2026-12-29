import { expect, test } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";

const id = "11111111-1111-4111-8111-111111111111";
const patch = "--- a/file.ts\n+++ b/file.ts\n@@ -8 +8 @@\n-old recorded value\n+saved recorded value\n";

for (const provider of ["codex", "claude"] as const) test(`${provider} shows a completed turn's saved files and opens a persistent review on desktop and mobile`, async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1");
    const NativeEventSource = window.EventSource;
    class ChatEventSource {
      readyState = 1;
      onopen: ((event: Event) => void) | null = null;
      onerror = null;
      onmessage = null;
      constructor() { setTimeout(() => this.onopen?.(new Event("open")), 0); }
      close() { this.readyState = 2; }
    }
    window.EventSource = function (url: string | URL, options?: EventSourceInit) {
      return /\/api\/(codex|claude)\/chat\//.test(String(url)) ? new ChatEventSource() : new NativeEventSource(url, options);
    } as unknown as typeof EventSource;
    Object.assign(window.EventSource, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
  });
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/codex/models?*", (route) => route.fulfill({ json: { result: { data: [] } } }));
  await page.route("**/api/claude/chat/commands?*", (route) => route.fulfill({ json: { commands: [] } }));
  const posts: string[] = [];
  const cwd = session.cwd;
  const path = `${cwd}/file.ts`;
  await page.route(`**/api/${provider}/chat/${id}*`, (route) => {
    if (route.request().method() !== "GET") { posts.push(route.request().url()); return route.fulfill({ json: {} }); }
    if (provider === "codex") return route.fulfill({ json: { thread: { thread: { id, turns: [{ id: "turn", status: "completed", items: [
      { type: "userMessage", id: "u", text: "Update files" },
      { type: "fileChange", id: "edit", status: "completed", changes: [{ path, kind: { type: "update" }, diff: patch }, { path: `${cwd}/old.ts`, kind: { type: "update", move_path: `${cwd}/new.ts` }, diff: "@@ -1 +1 @@\n-old\n+new\n" }] },
      { type: "fileChange", id: "failed", status: "failed", changes: [{ path: `${cwd}/failed.ts`, kind: { type: "add" }, diff: "failed" }] },
      { type: "agentMessage", id: "reply", text: "Changes saved" },
    ] }] } }, history: [], events: [] } });
    return route.fulfill({ json: { session: { id, title: "Review" }, history: [
      { type: "user", uuid: "u", message: { role: "user", content: "Update files" } },
      { type: "assistant", uuid: "call", piBlockIndex: 0, message: { id: "call", content: [{ type: "tool_use", id: "edit", name: "Edit", input: { file_path: path, old_string: "old recorded value", new_string: "saved recorded value" } }] } },
      { type: "user", uuid: "result", recordedChange: { version: 1, path, kind: "modified", patch }, message: { content: [{ type: "tool_result", tool_use_id: "edit", content: "Updated" }] } },
      { type: "assistant", uuid: "write", piBlockIndex: 0, message: { id: "write", content: [{ type: "tool_use", id: "write", name: "Write", input: { file_path: `${cwd}/written.ts`, content: "new text" } }] } },
      { type: "user", uuid: "write-result", message: { content: [{ type: "tool_result", tool_use_id: "write", content: "Written" }] } },
      { type: "assistant", uuid: "answer", piBlockIndex: 0, message: { id: "reply", content: [{ type: "text", text: "Changes saved" }] } },
    ], cursor: null, events: [], runtime: null, terminal: null, external: [] } });
  });
  const reads: URL[] = [];
  let gitReads = 0;
  await page.route("**/api/git/diff?*", (route) => { gitReads++; return route.fulfill({ json: { patch: "TODAY'S UNRELATED DIFF" } }); });
  await page.route(`**/api/agent-changes/${provider}/${id}?*`, (route) => {
    reads.push(new URL(route.request().url()));
    return route.fulfill({ json: { file: { path, kind: "modified", additions: 1, deletions: 1, edits: [{ toolCallId: "edit", patch }] }, truncated: false } });
  });
  await mockRunningSession(page, undefined, { busy: false });
  await page.evaluate(({ provider, id, cwd }) => {
    const tabId = `${provider}-chat:${id}`;
    localStorage.setItem(`pi-web:workspace-tabs:${encodeURIComponent(cwd)}`, JSON.stringify({ tabs: [{ id: tabId, label: "Review", kind: `${provider}-chat`, sourceSessionId: id, cwd }], activeId: tabId }));
  }, { provider, id, cwd });
  await page.goto("/");
  const tab = page.getByRole("tab", { name: "Review", exact: true });
  await expect(tab).toBeVisible({ timeout: 15000 });
  await tab.click();
  await expect(page.getByText("Changes saved", { exact: true })).toBeVisible({ timeout: 15000 });
  const summary = page.getByRole("region", { name: "Changes in this turn" });
  await expect(summary).toContainText("2 files · 2 edits");
  await expect(summary).not.toContainText("failed.ts");
  expect(await summary.evaluate((element) => element.getBoundingClientRect().width >= element.closest(".codex-aui-message")!.getBoundingClientRect().width * 0.95)).toBe(true);
  if (provider === "codex") await expect(summary).toContainText("old.ts → new.ts");
  else await expect(summary).toContainText("written.ts");
  await page.screenshot({ path: testInfo.outputPath(`${provider}-summary.png`) });
  expect(reads).toHaveLength(0);
  await summary.getByRole("button", { name: `View recorded changes: ${path}`, exact: true }).click();
  const review = page.getByRole("region", { name: "Recorded turn changes" });
  await expect(review).toContainText("saved recorded value", { timeout: 15000 });
  await expect(review).toContainText(`Recorded changes · ${provider}`);
  expect(reads[0].searchParams.get("entryId")).toBe(provider === "codex" ? "reply" : "reply:0");
  expect(reads[0].searchParams.get("cwd")).toBe(cwd);
  expect(gitReads).toBe(0);
  expect(posts).toHaveLength(0);
  await page.screenshot({ path: testInfo.outputPath(`${provider}-review.png`) });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await page.screenshot({ path: testInfo.outputPath(`${provider}-review-dark.png`) });
  await page.reload();
  await expect(review).toContainText("saved recorded value", { timeout: 15000 });
  expect(reads.length).toBeGreaterThan(1);
  const stored = await page.evaluate((cwd) => localStorage.getItem(`pi-web:right-panel-tabs:${encodeURIComponent(cwd)}`), cwd);
  expect(stored).toContain(`"provider":"${provider}"`);
  expect(stored).not.toContain("saved recorded value");
  await review.getByRole("button", { name: "Quote added line 8" }).click();
  await expect(page.locator(".codex-aui-thread .composer textarea:visible").first()).toHaveValue(/after line 8[\s\S]*saved recorded value/);
});
