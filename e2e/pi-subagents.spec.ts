import { test, expect } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";

const id = "22222222-2222-4222-8222-222222222222";
const base = { id, name: "Audit", status: "running", model: "resolved-child-model", provider: "child-provider", modelSource: "reported", thinkingLevel: "medium", thinkingSource: "reported",
  startedAt: Date.now(), updatedAt: Date.now(), activity: "Running read", tools: ["read"], turns: 1, timeoutSeconds: 600 };

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/models?*", (route) => route.fulfill({ json: { models: {}, modelList: [] } }));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
});

test("managed Pi sub-agents restore while the parent is idle, load results on demand and stop without a prompt", async ({ page }, testInfo) => {
  await mockRunningSession(page, undefined, { busy: false });
  let agents = [{ ...base }], resultReads = 0, stops = 0;
  await page.route(`**/api/agent/${session.id}`, (route) => route.fulfill({ json: { running: true, state: { isStreaming: false, isPromptRunning: false, subAgents: agents } } }));
  await page.route(`**/api/sessions/${session.id}/state`, (route) => route.fulfill({ json: { running: true, state: { isStreaming: false, isPromptRunning: false, subAgents: agents } } }));
  await page.route(`**/api/sessions/${session.id}/subagents*`, async (route) => {
    if (route.request().method() === "POST") {
      expect(route.request().postDataJSON()).toEqual({ action: "cancel", id });
      stops++; agents = [{ ...agents[0], status: "cancelled", activity: "Stopped" }];
      return route.fulfill({ json: { agents } });
    }
    resultReads++;
    return route.fulfill({ json: { job: { ...agents[0], status: "completed", task: "Audit", result: "Saved result\n" + "A-very-long-result-line".repeat(80), truncated: false } } });
  });
  await page.reload();
  const panel = page.getByRole("region", { name: "Managed Pi sub-agents" });
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: /Sub-agents/ }).click();
  await expect(panel).toContainText("Model: child-provider/resolved-child-model · Thinking: medium");
  await expect(panel).toContainText("Running read");
  expect(resultReads).toBe(0);
  await panel.getByRole("button", { name: "View Audit details" }).click();
  await expect(panel.getByRole("region", { name: "Audit result" })).toContainText("Saved result");
  await expect(panel).toContainText("Tool steps were not recorded for this task.");
  expect(resultReads).toBe(1);
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(page.getByRole("textbox", { name: "Message… Type / for commands, @ for files" })).toBeVisible();
  const bounds = await panel.boundingBox();
  expect(bounds!.height).toBeLessThanOrEqual(360);
  await page.screenshot({ path: testInfo.outputPath("managed-pi-subagents.png") });
  await panel.getByRole("button", { name: "Close details" }).click();
  await panel.getByRole("button", { name: "Stop Audit" }).click();
  await expect(panel).toContainText("Stopped"); expect(stops).toBe(1);
  await page.reload();
  await panel.getByRole("button", { name: /Sub-agents/ }).click();
  await expect(panel).toContainText("Stopped");
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Close Audit", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("Working on it", { exact: true })).toBeVisible();
  await expect(panel).toHaveCount(0);
  await page.getByRole("button", { name: "Show closed sub-agents" }).click();
  const history = page.getByRole("region", { name: "Closed Pi sub-agents" });
  await expect(history).toContainText("Audit");
  const beforeRestore = resultReads;
  await history.getByRole("button", { name: "Restore Audit" }).click();
  await expect(panel.getByRole("button", { name: "View Audit details" })).toBeVisible();
  expect(resultReads, "restoring a card only changes browser preferences").toBe(beforeRestore);
  await page.reload();
  await panel.getByRole("button", { name: /Sub-agents/ }).click();
  await expect(panel.getByRole("button", { name: "View Audit details" })).toBeVisible();
});

test("background metadata updates over the selected SSE after the parent turn finishes", async ({ page }) => {
  await page.addInitScript(({ sessionId, job }) => {
    const Native = window.EventSource;
    class Source {
      readyState = 1; onopen: ((event: Event) => void) | null = null; onmessage: ((event: { data: string }) => void) | null = null; onerror = null;
      constructor() {
        setTimeout(() => {
          this.onopen?.(new Event("open"));
          this.onmessage?.({ data: JSON.stringify({ type: "connected", sessionId }) });
          this.onmessage?.({ data: JSON.stringify({ type: "subagents_changed", agents: [job] }) });
          (window as unknown as { completeChild(): void }).completeChild = () => this.onmessage?.({ data: JSON.stringify({ type: "subagents_changed", agents: [{ ...job, status: "completed", activity: "Done", model: "actual-response-model" }] }) });
        }, 700);
      }
      close() { this.readyState = 2; }
    }
    window.EventSource = function (url: string | URL, opts?: EventSourceInit) { return String(url).includes(`/api/agent/${sessionId}/events`) ? new Source() : new Native(url, opts); } as unknown as typeof EventSource;
    Object.assign(window.EventSource, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
  }, { sessionId: session.id, job: base });
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  let finished = false, reads = 0;
  await page.route(`**/api/sessions/${session.id}/subagents?*`, (route) => {
    reads++;
    return route.fulfill({ json: { job: { ...base, status: finished ? "completed" : "running", task: "Audit", result: finished ? "Pushed completion result" : "", truncated: false } } });
  });
  const panel = page.getByRole("region", { name: "Managed Pi sub-agents" });
  await expect(panel).toContainText("1 running");
  await panel.getByRole("button", { name: /Sub-agents/ }).click();
  await panel.getByRole("button", { name: "View Audit details" }).click();
  await expect(panel).toContainText("This task is still running");
  finished = true;
  await page.evaluate(() => (window as unknown as { completeChild(): void }).completeChild());
  await expect(panel).toContainText("Model: child-provider/actual-response-model");
  await expect(panel).toContainText("Done");
  await expect(panel).toContainText("Pushed completion result");
  expect(reads).toBe(2);
  await expect(panel.getByRole("button", { name: "Stop Audit" })).toHaveCount(0);
  await panel.getByRole("button", { name: "Close finished sub-agents" }).click();
  await expect(panel).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { completeChild(): void }).completeChild());
  await expect(panel).toHaveCount(0);
  expect(agentPosts.filter((body) => body.type === "prompt")).toHaveLength(0);
});

test("closing finished tasks leaves active work visible and a late result cannot reopen the closed card", async ({ page }) => {
  await mockRunningSession(page, undefined, { busy: false });
  const finished = { ...base, status: "completed" }, running = { ...base, id: "33333333-3333-4333-8333-333333333333", name: "Worker" };
  for (const path of [`/api/agent/${session.id}`, `/api/sessions/${session.id}/state`]) {
    await page.route(`**${path}`, (route) => route.fulfill({ json: { running: true, state: { isStreaming: false, isPromptRunning: false, subAgents: [finished, running] } } }));
  }
  let reads = 0, posts = 0;
  let release = () => {};
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**/api/sessions/${session.id}/subagents*`, async (route) => {
    if (route.request().method() === "POST") posts++;
    reads++; await pending;
    await route.fulfill({ json: { job: { ...finished, task: "Audit", result: "Late saved result", truncated: false } } }).catch(() => {});
  });
  await page.reload();
  const panel = page.getByRole("region", { name: "Managed Pi sub-agents" });
  await panel.getByRole("button", { name: /Sub-agents/ }).click();
  await panel.getByRole("button", { name: "View Audit details" }).click();
  await expect.poll(() => reads).toBe(1);
  await panel.getByRole("button", { name: "Close finished sub-agents" }).click();
  await expect(panel).toContainText("Worker");
  await expect(panel.getByRole("button", { name: "View Audit details" })).toHaveCount(0);
  release();
  await expect(panel.getByRole("button", { name: "Stop Worker" })).toBeEnabled();
  await expect(panel.getByRole("region", { name: "Audit result" })).toHaveCount(0);
  expect(posts).toBe(0);
  await page.reload();
  await panel.getByRole("button", { name: /Sub-agents/ }).click();
  await expect(panel.getByRole("button", { name: "Stop Worker" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "View Audit details" })).toHaveCount(0);
});

test("the real sub-agent API compiles and returns a bounded missing-session response", async ({ request }) => {
  const response = await request.get("/api/sessions/missing-managed-child-test/subagents");
  expect(response.status()).toBe(404);
  expect((await response.json()).error).toBe("Session not found");
});


test("details explain the original task, tool failures, duration and legacy trace availability", async ({ page }, testInfo) => {
  await mockRunningSession(page, undefined, { busy: false });
  const ended = { ...base, status: "failed", activity: "Failed", completedAt: base.startedAt + 65000, updatedAt: base.startedAt + 65000, stepsVersion: 4, error: "Provider failed after write" };
  const state = { running: true, state: { isStreaming: false, subAgents: [ended] } };
  for (const path of [`/api/agent/${session.id}`, `/api/sessions/${session.id}/state`]) await page.route(`**${path}`, (route) => route.fulfill({ json: state }));
  let reads = 0;
  await page.route(`**/api/sessions/${session.id}/subagents?*`, (route) => {
    reads++;
    return route.fulfill({ json: { job: { ...ended, task: "Review only src/very-long-file-name.ts and report the failure. ".repeat(15), result: "Partial findings", truncated: false, steps: [
      { id: "read-1", tool: "read", status: "completed", startedAt: base.startedAt, completedAt: base.startedAt + 500 },
      { id: "write-1", tool: "write", status: "failed", startedAt: base.startedAt + 500, completedAt: base.startedAt + 2500 },
    ] } } });
  });
  await page.reload();
  const panel = page.getByRole("region", { name: "Managed Pi sub-agents" });
  await panel.getByRole("button", { name: /Sub-agents/ }).click();
  expect(reads).toBe(0);
  await panel.getByRole("button", { name: "View Audit details" }).click();
  const details = panel.getByRole("region", { name: "Audit details" });
  await expect(details).toContainText("1m 5s");
  await expect(details).toContainText("10m 0s");
  await details.getByText("Original task", { exact: true }).click();
  await expect(details).toContainText("Review only src/very-long-file-name.ts");
  const steps = details.getByRole("region", { name: "Audit tool steps" });
  await expect(steps).toContainText("readDone500ms");
  await expect(steps).toContainText("writeFailed2s");
  await expect(details.getByRole("region", { name: "Audit result" })).toContainText("Provider failed after write");
  await details.getByText("Original task", { exact: true }).click();
  await steps.scrollIntoViewIfNeeded();
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("subagent-tool-details.png") });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await page.screenshot({ path: testInfo.outputPath("subagent-tool-details-dark.png") });
  expect(reads).toBe(1);
});

test("open tool details follow pushed revisions and close without polling or reopening from a late read", async ({ page }) => {
  await page.addInitScript(({ sessionId, job }) => {
    const Native = window.EventSource;
    class Source {
      readyState = 1; onopen: ((event: Event) => void) | null = null; onmessage: ((event: { data: string }) => void) | null = null; onerror = null;
      constructor() {
        setTimeout(() => {
          this.onopen?.(new Event("open"));
          this.onmessage?.({ data: JSON.stringify({ type: "connected", sessionId }) });
          this.onmessage?.({ data: JSON.stringify({ type: "subagents_changed", agents: [{ ...job, stepsVersion: 0 }] }) });
          (window as unknown as { updateChild(version: number): void }).updateChild = (version) => this.onmessage?.({ data: JSON.stringify({ type: "subagents_changed", agents: [{ ...job, stepsVersion: version, updatedAt: job.updatedAt + version }] }) });
        }, 700);
      }
      close() { this.readyState = 2; }
    }
    window.EventSource = function (url: string | URL, opts?: EventSourceInit) { return String(url).includes(`/api/agent/${sessionId}/events`) ? new Source() : new Native(url, opts); } as unknown as typeof EventSource;
    Object.assign(window.EventSource, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
  }, { sessionId: session.id, job: base });
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  let version = 0, reads = 0, release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**/api/sessions/${session.id}/subagents?*`, async (route) => {
    reads++;
    const snapshot = version;
    if (snapshot === 3) await gate;
    await route.fulfill({ json: { job: { ...base, task: "Audit", result: "", truncated: false, stepsVersion: snapshot, updatedAt: base.updatedAt + snapshot,
      steps: snapshot ? [{ id: "read-1", tool: "read", status: "completed", startedAt: base.startedAt, completedAt: base.startedAt + 2000 }] : [] } } }).catch(() => {});
  });
  const panel = page.getByRole("region", { name: "Managed Pi sub-agents" });
  await expect(panel).toContainText("1 running");
  await panel.getByRole("button", { name: /Sub-agents/ }).click();
  await panel.getByRole("button", { name: "View Audit details" }).click();
  await expect(panel).toContainText("No tool calls recorded.");
  await page.waitForTimeout(1200); // A visible clock ticks, but no read occurs without a pushed revision.
  expect(reads).toBe(1);
  version = 2;
  await page.evaluate(() => (window as unknown as { updateChild(version: number): void }).updateChild(2));
  await expect(panel.getByRole("region", { name: "Audit tool steps" })).toContainText("readDone2s");
  expect(reads).toBe(2);
  version = 3;
  await page.evaluate(() => (window as unknown as { updateChild(version: number): void }).updateChild(3));
  await expect.poll(() => reads).toBe(3);
  await panel.getByRole("button", { name: "Close details" }).click();
  release();
  await expect(panel.getByRole("region", { name: "Audit details" })).toHaveCount(0);
  expect(agentPosts.filter((body) => body.type === "prompt")).toHaveLength(0);
});
