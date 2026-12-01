import { expect, test } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1");
    const Native = window.EventSource;
    class ChatSource {
      readyState = 1; onopen: ((event: Event) => void) | null = null; onmessage = null; onerror = null;
      constructor() { setTimeout(() => this.onopen?.(new Event("open")), 0); }
      close() { this.readyState = 2; }
    }
    window.EventSource = function (url: string | URL, options?: EventSourceInit) { return /\/api\/(codex|claude)\/chat\//.test(String(url)) ? new ChatSource() : new Native(url, options); } as unknown as typeof EventSource;
    Object.assign(window.EventSource, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
  });
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/codex/models?*", (route) => route.fulfill({ json: { result: { data: [] } } }));
  await page.route("**/api/claude/chat/commands?*", (route) => route.fulfill({ json: { commands: [] } }));
});

test("Pi cards show each child's reported model, keep configured models distinct and survive reload", async ({ page }, testInfo) => {
  const messages = [
    { role: "user", content: "Use the agents", timestamp: 1 },
    { role: "assistant", content: [{ type: "toolCall", toolCallId: "agents", toolName: "subagent", input: { tasks: [{ agent: "audit" }, { agent: "code" }] } }], timestamp: 2 },
    { role: "toolResult", toolCallId: "agents", toolName: "subagent", content: [{ type: "text", text: "Completed both tasks" }], details: { mode: "parallel", results: [{ agent: "audit", model: "configured-alias", actualProvider: "provider-a", actualModel: "resolved-a", thinkingLevel: "high" }, { agent: "code", model: "configured-b", thinkingLevel: "low" }] }, timestamp: 3 },
    { role: "assistant", content: [{ type: "text", text: "Working on it" }], timestamp: 4 },
  ];
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false, messages });
  const models = page.getByRole("region", { name: "Pi sub-agent models" });
  await expect(models).toContainText("Model: provider-a/resolved-a · Requested thinking: high");
  await expect(models).toContainText("Configured model: configured-b · Requested thinking: low");
  await expect(models).not.toContainText("configured-alias");
  expect(await models.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("pi-subagent-models.png") });
  await page.reload();
  await expect(models).toContainText("provider-a/resolved-a");
  expect(agentPosts.filter((body) => body.type === "prompt")).toHaveLength(0);
});

test("Pi live progress retains model metadata even when an update has no text output", async ({ page }) => {
  await page.addInitScript((id) => {
    const Native = window.EventSource;
    class AgentSource {
      readyState = 1; onopen: ((event: Event) => void) | null = null; onmessage: ((event: { data: string }) => void) | null = null; onerror = null;
      constructor() {
        setTimeout(() => {
          this.onopen?.(new Event("open"));
          this.onmessage?.({ data: JSON.stringify({ type: "connected", sessionId: id }) });
          this.onmessage?.({ data: JSON.stringify({ type: "tool_execution_start", toolCallId: "child", toolName: "subagent", args: { agent: "audit", model: "requested-alias" } }) });
          this.onmessage?.({ data: JSON.stringify({ type: "tool_execution_update", toolCallId: "child", partialResult: { details: { results: [{ agent: "audit", actualProvider: "provider-live", actualModel: "live-model", thinkingLevel: "medium" }] } } }) });
        }, 500);
      }
      close() { this.readyState = 2; }
    }
    window.EventSource = function (url: string | URL, options?: EventSourceInit) { return String(url).includes(`/api/agent/${id}/events`) ? new AgentSource() : new Native(url, options); } as unknown as typeof EventSource;
    Object.assign(window.EventSource, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
  }, session.id);
  await mockRunningSession(page, undefined, { busy: true });
  await expect(page.getByRole("region", { name: "Pi sub-agent models" })).toContainText("Model: provider-live/live-model · Requested thinking: medium");
});

test("Pi background spawn keeps its captured child configuration through management and reload", async ({ page }) => {
  const child = { id: "background-child", agent: "reviewer", state: "running" };
  const metadata = [{ id: child.id, name: child.agent, model: "child-at-spawn", provider: "child-provider", modelSource: "configured", thinkingLevel: "low", thinkingSource: "configured" }];
  const messages = [
    { role: "user", content: "Review in the background", timestamp: 1 },
    { role: "assistant", content: [{ type: "toolCall", toolCallId: "spawn", toolName: "subagent_spawn", input: { agent: "reviewer" } }], timestamp: 2 },
    { role: "toolResult", toolCallId: "spawn", toolName: "subagent_spawn", content: [{ type: "text", text: "Spawned child" }], details: { agent: child, piWebSubAgents: metadata }, timestamp: 3 },
    { role: "assistant", content: [{ type: "toolCall", toolCallId: "manage", toolName: "subagent_manage", input: { action: "list" } }], timestamp: 4 },
    { role: "toolResult", toolCallId: "manage", toolName: "subagent_manage", content: [{ type: "text", text: "Child running" }], details: { agents: [child], piWebSubAgents: metadata }, timestamp: 5 },
    { role: "assistant", content: [{ type: "text", text: "Working on it" }], timestamp: 6 },
  ];
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false, messages });
  const roster = page.getByRole("region", { name: "Pi sub-agent models" });
  await expect(roster).toContainText("Configured model: child-provider/child-at-spawn · Requested thinking: low");
  await expect(roster.locator(".subagent-model")).toHaveCount(1);
  await page.reload();
  await expect(roster).toContainText("Configured model: child-provider/child-at-spawn");
  expect(await roster.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(agentPosts.filter((body) => body.type === "prompt")).toHaveLength(0);
});

for (const provider of ["codex", "claude"] as const) test(`${provider} child models come from saved child records and keep requested aliases distinct`, async ({ page }, testInfo) => {
  const id = "11111111-1111-4111-8111-111111111111", tool = "toolu_child";
  if (provider === "codex") {
    await page.route("**/api/agent/running/events", (route) => route.fulfill({ headers: { "Content-Type": "text/event-stream" }, body: `data: ${JSON.stringify({ type: "codex_runtimes", runtimes: [{ threadId: id, cwd: session.cwd, state: "running", agents: [{ id: "child", name: "audit", status: "running", startedAt: Date.now(), updatedAt: Date.now() }] }] })}\n\n` }));
  }
  await page.route(`**/api/${provider}/chat/${id}*`, (route) => {
    if (provider === "codex") return route.fulfill({ json: { thread: { thread: { id, turns: [{ id: "turn", status: "completed", items: [
      { type: "userMessage", id: "u", text: "Audit files" },
      { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", receiverThreadIds: ["child"], model: "requested-codex", reasoningEffort: "max", agentsStates: { child: { status: "running" } } },
      { type: "subAgentActivity", id: "creation", kind: "started", agentThreadId: "child", agentPath: "/root/audit", model: "resolved-codex", reasoningEffort: "medium" },
      { type: "agentMessage", id: "a", text: "Delegated" },
    ] }] } }, history: [], events: [] } });
    return route.fulfill({ json: { session: { id, title: "Models" }, history: [
      { type: "user", uuid: "u", message: { content: "Audit files" } },
      { type: "assistant", uuid: "call", message: { id: "call", content: [{ type: "tool_use", id: tool, name: "Agent", input: { description: "Audit", model: "sonnet" } }] } },
      { type: "user", uuid: "r", message: { content: [{ type: "tool_result", tool_use_id: tool, content: "Done" }] } },
    ], events: [], cursor: null, runtime: null, terminal: null, external: [] } });
  });
  await page.route(`**/api/claude/chat/${id}/agents/${tool}?*`, (route) => route.fulfill({ json: { records: [{ type: "assistant", uuid: "child-reply", message: { id: "child-reply", model: "claude-opus-4-6", content: [{ type: "text", text: "Audit complete" }] } }], truncated: false } }));
  await mockRunningSession(page, undefined, { busy: false });
  await page.evaluate(({ provider, id, cwd }) => {
    const tab = { id: `${provider}-chat:${id}`, kind: `${provider}-chat`, label: "Models", sourceSessionId: id, cwd };
    localStorage.setItem(`pi-web:workspace-tabs:${encodeURIComponent(cwd)}`, JSON.stringify({ tabs: [tab], activeId: tab.id }));
  }, { provider, id, cwd: session.cwd });
  await page.goto("/");
  await page.getByRole("tab", { name: "Models", exact: true }).click();
  await expect(page.getByRole("tab", { name: "Models", exact: true })).toHaveAttribute("aria-selected", "true");
  if (provider === "codex") {
    const card = page.getByTestId("codex-agents-card");
    await expect(card).toContainText("Model: resolved-codex · Thinking: medium");
    const status = page.getByRole("region", { name: "Chat sub-agents" });
    await status.getByRole("button", { name: /Sub-agents/ }).click();
    await expect(status).toContainText("Model: resolved-codex · Thinking: medium");
  } else {
    const steps = page.locator(".claude-agent-steps");
    await expect(steps).toContainText("Configured model: sonnet");
    await steps.getByRole("button", { name: /Agent steps/ }).click();
    await expect(steps).toContainText("Model: claude-opus-4-6");
    await expect(steps).not.toContainText("Configured model: sonnet");
  }
  await page.screenshot({ path: testInfo.outputPath(`${provider}-subagent-models.png`) });
});
