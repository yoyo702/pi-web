import { expect, test, type Page } from "./support/test";
import { chatAction, deleteChat } from "./support/chat-list";
import { mockRunningSession, session } from "./support/mock-running-session";

function assertPostedTypes(agentPosts: Array<Record<string, unknown>>, expected: string[]) {
  expect(agentPosts.map((post) => post.type)).toEqual(expected);
}

async function capturePiStreams(page: Page) {
  await page.addInitScript(() => {
    const OriginalEventSource = window.EventSource;
    const streams: EventSource[] = [];
    (window as unknown as { __piStreams: EventSource[] }).__piStreams = streams;
    window.EventSource = function (url: string | URL, init?: EventSourceInit) {
      const stream = new OriginalEventSource(url, init);
      streams.push(stream);
      return stream;
    } as unknown as typeof EventSource;
    Object.assign(window.EventSource, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
  });
}

async function emitPiEvent(page: Page, event: Record<string, unknown>) {
  await page.evaluate(({ id, event }) => {
    const streams = (window as unknown as { __piStreams: EventSource[] }).__piStreams;
    const stream = streams.find((item) => item.url.endsWith(`/api/agent/${id}/events`) && item.readyState !== EventSource.CLOSED);
    if (!stream) throw new Error("Pi event stream is missing");
    stream.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
  }, { id: session.id, event });
}

async function captureCopiedText(page: Page) {
  await page.evaluate(() => {
    const captured = window as unknown as { __copiedNotice: string };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async (value: string) => { captured.__copiedNotice = value; },
    } });
  });
}

test("a restored compaction failure remains readable and copyable after notices expire and after reload", async ({ page }) => {
  const error = "Summary request timed out after 120 seconds\nThe provider did not finish segment 2";
  await mockRunningSession(page, undefined, { busy: false, recoveryProgress: {
    status: "failed", phase: "summarizing", startedAt: 1, updatedAt: 2, totalBytes: 500000, completedBytes: 200000,
    segmentsCompleted: 1, error, model: "test/model", requestStage: "requesting",
  } });
  const failure = page.getByRole("alert", { name: "Context compaction failure" });
  await expect(failure).toContainText(error);
  await page.clock.install();
  await page.clock.fastForward(6000);
  await expect(failure).toBeVisible();
  await captureCopiedText(page);
  await failure.getByRole("button", { name: "Copy compaction error" }).click();
  expect(await page.evaluate(() => (window as unknown as { __copiedNotice: string }).__copiedNotice)).toContain(error);
  await failure.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(failure).toHaveCount(0);
  await page.reload();
  await expect(failure).toContainText(error);
});

test("memory pressure remains visible after notices expire and cleanup does not resubmit a task", async ({ page }) => {
  let cleanups = 0;
  await page.route("**/api/agent/running/events", (route) => route.fulfill({ headers: { "Content-Type": "text/event-stream" }, body: 'data: {"type":"running","runningSessionIds":[]}\n\n' }));
  const pressure = { heapUsedMB: 7618, heapLimitMB: 8384, sampledAt: 1, acceptingNewWork: false, pressure: "high" };
  await page.route("**/api/server-memory", async (route) => {
    if (route.request().method() === "POST") cleanups++;
    const memory = cleanups ? { ...pressure, heapUsedMB: 3000, sampledAt: 2, acceptingNewWork: true, pressure: "normal" } : pressure;
    await route.fulfill({ json: { memory } });
  });
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  const banner = page.getByRole("alert", { name: "Server memory pressure", exact: true });
  await expect(banner).toContainText("New tasks are paused");
  await page.clock.install();
  await page.clock.fastForward(6000);
  await expect(banner).toBeVisible();
  await banner.getByRole("button", { name: "Reclaim idle memory", exact: true }).click();
  await expect(banner).toHaveCount(0);
  expect(cleanups).toBe(1);
  expect(agentPosts.filter((post) => post.type === "prompt")).toEqual([]);
});

const syncCases = [false, true].flatMap((busy) => ["reconnect", "pageshow", "online"].map((trigger) => ({ trigger, busy })));
for (const { trigger, busy } of syncCases) test(`Pi fills missed history on ${trigger} without reactivating the conversation (${busy ? "running" : "idle"})`, async ({ page }) => {
  await capturePiStreams(page);
  let latest = false;
  let detailReads = 0;
  const finalReply = "This reply was written while the phone was disconnected";
  await mockRunningSession(page, undefined, {
    busy,
    detailRespond: () => {
      detailReads++;
      if (!latest) return null;
      return { status: 200, json: {
        sessionId: session.id, filePath: session.path, info: { ...session, modified: "2026-11-03T00:01:00Z" },
        leafId: "reconnected-tip", tree: [], context: {
          messages: [
            { role: "user", content: "Start the task", timestamp: 1 },
            { role: "assistant", content: [{ type: "text", text: "Working on it" }], stopReason: "stop", timestamp: 2 },
            { role: "assistant", content: [{ type: "text", text: finalReply }], stopReason: "stop", timestamp: 3 },
          ], entryIds: ["user-1", "tip", "reconnected-tip"], thinkingLevel: "medium",
        },
      } };
    },
  });
  const initialReads = detailReads;
  latest = true;
  if (trigger === "reconnect") await emitPiEvent(page, { type: "connected", sessionId: session.id });
  else await page.evaluate((event) => window.dispatchEvent(new Event(event)), trigger);
  await expect(page.getByText(finalReply, { exact: true })).toBeVisible();
  expect(detailReads).toBeGreaterThan(initialReads);
  const activity = page.getByRole("status", { name: "Agent activity" });
  if (busy) await expect(activity).toBeVisible();
  else await expect(activity).toHaveCount(0);
});

test("an idle phone restores a run started on another device and its pending question on resume", async ({ page }) => {
  await capturePiStreams(page);
  await mockRunningSession(page, undefined, { busy: false });
  await page.route(`**/api/sessions/${session.id}/state`, (route) => route.fulfill({ json: {
    running: true, state: { isStreaming: true, isPromptRunning: true, isCompacting: false,
      pendingExtensionUiRequests: [{ type: "extension_ui_request", id: "resumed-question", method: "confirm", title: "Question from the PC", message: "Continue the task?" }],
    },
  } }));
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByRole("dialog")).toContainText("Question from the PC");
  await expect(page.getByRole("status", { name: "Agent activity" })).toBeVisible();
});

test("Pi notices wrap, pause while focused and copy the whole error", async ({ page }) => {
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await capturePiStreams(page);
  await mockRunningSession(page);
  await captureCopiedText(page);
  const detail = `Server memory pressure: 3900 / 4288 MiB heap.\n${"/very_long_path".repeat(100)}\nLast diagnostic line`;
  await emitPiEvent(page, { type: "prompt_error", errorMessage: detail });
  const shelf = page.getByRole("region", { name: "Conversation notices" });
  const message = shelf.locator(".notice-shelf-message");
  await expect(message).toHaveText(detail);
  await shelf.getByLabel("Scrollable notices").focus();
  expect(await message.textContent()).toBe(detail);
  const layout = await message.evaluate((element) => ({
    whiteSpace: getComputedStyle(element).whiteSpace,
    selectable: getComputedStyle(element).userSelect,
    fits: element.scrollWidth <= element.clientWidth + 1,
  }));
  expect(layout).toEqual({ whiteSpace: "pre-wrap", selectable: "text", fits: true });
  await page.clock.fastForward(6000);
  await expect(message).toBeVisible();
  await shelf.getByRole("button", { name: "Copy notice", exact: true }).click();
  await expect(shelf.getByRole("button", { name: "Copy notice", exact: true })).toHaveText("Copied");
  expect(await page.evaluate(() => (window as unknown as { __copiedNotice: string }).__copiedNotice)).toBe(detail);
  await page.mouse.move(0, 0);
  await shelf.evaluate(() => (document.activeElement as HTMLElement)?.blur());
  await page.clock.fastForward(4000);
  await expect(message).toBeVisible();
  await page.clock.fastForward(1100);
  await expect(shelf).toHaveCount(0);
});

test("Pi notices expire independently after five seconds and repeats reset only their own timer", async ({ page }) => {
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await capturePiStreams(page);
  await mockRunningSession(page);
  await emitPiEvent(page, { type: "prompt_error", errorMessage: "First failure" });
  const shelf = page.getByRole("region", { name: "Conversation notices" });
  await expect(shelf.locator("article")).toHaveCount(1);
  await page.clock.fastForward(4000);
  await emitPiEvent(page, { type: "prompt_error", errorMessage: "Second failure" });
  await expect(shelf.locator("article")).toHaveCount(2);
  await page.clock.fastForward(1100);
  await expect(shelf.getByText("First failure", { exact: true })).toHaveCount(0);
  await expect(shelf.getByText("Second failure", { exact: true })).toBeVisible();
  await page.clock.fastForward(2900);
  await emitPiEvent(page, { type: "prompt_error", errorMessage: "Second failure" });
  await expect(shelf.getByLabel("Repeated 2 times")).toBeVisible();
  await page.clock.fastForward(4000);
  await expect(shelf.getByText("Second failure", { exact: true })).toBeVisible();
  await page.clock.fastForward(1100);
  await expect(shelf).toHaveCount(0);
});

test("Pi notices pause for hovering and selected text until reading ends", async ({ page }) => {
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await capturePiStreams(page);
  await mockRunningSession(page);
  await emitPiEvent(page, { type: "prompt_error", errorMessage: "Keep this diagnostic readable" });
  const shelf = page.getByRole("region", { name: "Conversation notices" });
  // A real pointer move: React derives onPointerEnter/Leave from pointerover/out, which a bare dispatched pointerenter does not trigger.
  await shelf.hover();
  await page.clock.fastForward(6000);
  await expect(shelf).toBeVisible();
  await shelf.locator(".notice-shelf-message").evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await page.mouse.move(0, 0);
  await page.clock.fastForward(6000);
  await expect(shelf).toBeVisible();
  await page.evaluate(() => {
    document.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
  });
  await page.clock.fastForward(5100);
  await expect(shelf).toHaveCount(0);
});

test("Pi information is one line over the chat that opens to the full text", async ({ page }) => {
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await capturePiStreams(page);
  await mockRunningSession(page);
  await captureCopiedText(page);
  const chat = page.locator("[data-reading-viewport]"), before = await chat.boundingBox();
  const rewrite = `RTK rewrite: ssh server '${"cd ~/projects; grep -n admin README.md | ".repeat(8)}'`;
  for (const [id, message] of [["one", "## Historian recovery\n\nHistorian failed before, retrying"], ["two", rewrite]])
    await emitPiEvent(page, { type: "extension_ui_request", id, method: "notify", notifyType: "info", message });
  const line = page.getByRole("region", { name: "Conversation information" });
  await expect(line).toContainText("RTK rewrite");
  await expect(line.getByLabel("1 more")).toBeVisible();
  expect((await line.boundingBox())!.height).toBeLessThan(36);
  expect(await chat.boundingBox()).toEqual(before);
  await expect(page.getByRole("region", { name: "Conversation notices" })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("line.png") });

  await line.getByRole("button", { name: /RTK rewrite/ }).click();
  await expect(line.locator(".notice-shelf-message").first()).toHaveText(rewrite);
  await page.clock.fastForward(6000);
  await expect(line.locator("article")).toHaveCount(2);
  await line.getByRole("button", { name: "Copy notice" }).first().click();
  expect(await page.evaluate(() => (window as unknown as { __copiedNotice: string }).__copiedNotice)).toBe(rewrite);
  await emitPiEvent(page, { type: "prompt_error", errorMessage: "A failure keeps its own place" });
  await expect(page.getByRole("region", { name: "Conversation notices" })).toContainText("A failure keeps its own place");
  await page.screenshot({ path: test.info().outputPath("open.png") });
  await line.getByRole("button", { name: /Information/ }).click();
  await page.mouse.move(0, 0);
  await page.clock.fastForward(5100);
  await expect(line).toHaveCount(0);
});

test("many Pi notices scroll, repeated errors merge, and all text can be copied before dismissal", async ({ page }) => {
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await capturePiStreams(page);
  await mockRunningSession(page);
  await captureCopiedText(page);
  for (let i = 0; i < 8; i++) await emitPiEvent(page, { type: "prompt_error", errorMessage: `Error ${i}\nDiagnostic ${i}` });
  await emitPiEvent(page, { type: "prompt_error", errorMessage: "Error 7\nDiagnostic 7" });
  const shelf = page.getByRole("region", { name: "Conversation notices" });
  await expect(shelf.locator("article")).toHaveCount(8);
  await expect(shelf.getByLabel("Repeated 2 times")).toBeVisible();
  expect(await shelf.getByLabel("Scrollable notices").evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  await shelf.getByRole("button", { name: "Copy all notices" }).click();
  const copied = await page.evaluate(() => (window as unknown as { __copiedNotice: string }).__copiedNotice);
  expect(copied).toContain("[Error ×2]\nError 7\nDiagnostic 7");
  expect(copied).toContain("Error 0\nDiagnostic 0");
  await shelf.locator("article").first().getByRole("button", { name: "Dismiss notice", exact: true }).click();
  await expect(shelf.locator("article")).toHaveCount(7);
  await shelf.getByRole("button", { name: "Dismiss all notices" }).click();
  await expect(shelf).toHaveCount(0);
});

test("provider errors offer a copy action for the original error, including response metadata", async ({ page }) => {
  const raw = '400 {"error":{"message":"Provider rejected this request","code":"context_length_exceeded"},"request_id":"debug-123"}';
  await mockRunningSession(page, undefined, { busy: false,
    messages: [{ role: "user", content: "Start the task", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "Working on it" }], timestamp: 2 },
      { role: "assistant", content: [], stopReason: "error", errorMessage: raw, timestamp: 3 }],
    entryIds: ["user-1", "tip", "failure"],
  });
  await captureCopiedText(page);
  await page.getByRole("button", { name: "Copy error", exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { __copiedNotice: string }).__copiedNotice)).toBe(raw);
});

test("a Pi progress update about later confirmation stays in chat without a reply reminder", async ({ page }) => {
  const progress = "两个做完后，我分别核对，再请你确认合并。\n\n现在不需要你操作，可以继续试玩。";
  await mockRunningSession(page, undefined, { busy: false,
    messages: [{ role: "user", content: "进度怎么样？", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "Working on it" }], timestamp: 2 },
      { role: "assistant", content: [{ type: "text", text: progress }], stopReason: "stop", timestamp: 3 }],
    entryIds: ["user-1", "progress", "tip"],
  });
  await expect(page.getByText("现在不需要你操作，可以继续试玩。", { exact: true })).toBeVisible();
  await expect(page.getByRole("status", { name: "Reply requested" })).toHaveCount(0);
});

for (const pinned of [false, true]) test(`a finished background Pi question is visible after reopening${pinned ? " while a pinned historical view stays until requested" : " with an old automatic leaf"}`, async ({ page }) => {
  const question = "1. **要不要 push 到远程**？\n2. **要不要重新构建一次**，检查 `/version`？";
  await page.addInitScript(({ id, pinned }) => {
    localStorage.setItem(`pi-web:active-leaf:${id}`, "old-tip");
    if (pinned) localStorage.setItem(`pi-web:active-leaf:mode:${id}`, "pinned");
  }, { id: session.id, pinned });
  await page.route("**/api/agent/running/events", (route) => route.fulfill({
    headers: { "Content-Type": "text/event-stream" },
    body: `data: ${JSON.stringify({ type: "notifications", unread: 0, notifications: [{ id: "question-hint", kind: "pi", event: "completed", targetId: session.id, cwd: session.cwd, title: "Shadow", path: session.path, createdAt: Date.now(), read: true, replyPending: true, detail: question }] })}\n\n`,
  }));
  const requests: URL[] = [];
  await mockRunningSession(page, undefined, { busy: false, detailRespond: (url) => {
    requests.push(url);
    const latest = !url.searchParams.has("leafId") || url.searchParams.get("followLeaf") === "1";
    const messages = [{ role: "user", content: "Start the task", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "Working on it" }], stopReason: "stop", timestamp: 2 },
      ...(latest ? [{ role: "assistant", content: [{ type: "text", text: question }], stopReason: "stop", timestamp: 3 }] : [])];
    return { status: 200, json: { sessionId: session.id, filePath: session.path, info: session, leafId: latest ? "question-tip" : "old-tip", tree: [], context: { messages, entryIds: latest ? ["u1", "old-tip", "question-tip"] : ["u1", "old-tip"] } } };
  } });
  expect(requests[0].searchParams.get("followLeaf")).toBe(pinned ? null : "1");
  const reminder = page.getByRole("status", { name: "Reply requested" }).last();
  await expect(reminder).toBeVisible();
  await expect(reminder.locator("li")).toHaveCount(2);
  await expect(reminder.locator("code")).toHaveText("/version");
  await reminder.getByRole("button", { name: "View question" }).click();
  await expect.poll(() => requests.some((request) => !request.searchParams.has("leafId"))).toBe(true);
  await expect(page.getByText("要不要重新构建一次", { exact: true }).first()).toBeVisible();
});

test("a closed Pi session clears waiting immediately even when history reload fails", async ({ page }) => {
  await capturePiStreams(page);
  const { agentPosts } = await mockRunningSession(page);
  await expect(page.getByText("Waiting for model...", { exact: true })).toBeVisible();
  await page.route(`**/api/sessions/${session.id}?*`, (route) => route.fulfill({ status: 500, json: { error: "History unavailable" } }));
  const closed = await page.evaluate((id) => {
    const streams = (window as unknown as { __piStreams: EventSource[] }).__piStreams;
    // Development strict mode closes the first stream its effect opened: pick the live one.
    const stream = streams.find((item) => item.url.endsWith(`/api/agent/${id}/events`) && item.readyState !== EventSource.CLOSED);
    if (!stream) return false;
    stream.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "session_closed" }) }));
    return stream.readyState === EventSource.CLOSED;
  }, session.id);
  expect(closed).toBe(true);
  await expect(page.getByText("Waiting for model...", { exact: true })).toHaveCount(0, { timeout: 3_000 });
  await expect(page.getByText("Thinking...", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Working on it", { exact: true })).toBeVisible();
  expect(agentPosts.filter((post) => post.type === "abort")).toEqual([]);
});

test("a compaction-only session restores its progress after reload and reconciles a missed end", async ({ page }) => {
  const recoveryProgress = { status: "running" as const, phase: "summarizing" as const, startedAt: 1, updatedAt: 2, totalBytes: 1000, completedBytes: 800, segmentsCompleted: 4 };
  await mockRunningSession(page, undefined, { busy: false, compacting: true, recoveryProgress });
  const activity = page.getByRole("status", { name: "Agent activity" });
  await expect(activity).toHaveText("Compacting context · 80% saved · segment 5");
  await expect(page.getByText("Thinking...", { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(activity).toHaveText("Compacting context · 80% saved · segment 5");
  const settledState = { running: true, state: { isStreaming: false, isPromptRunning: false, isCompacting: false, contextRecovery: { ...recoveryProgress, status: "completed" } } };
  // Page resume reads the read-only state endpoint; periodic reconciliation
  // reads the agent endpoint. Both must describe the same settled session.
  await page.route(`**/api/agent/${session.id}`, (route) => route.fulfill({ json: settledState }));
  await page.route(`**/api/sessions/${session.id}/state`, (route) => route.fulfill({ json: settledState }));
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(activity).toHaveCount(0, { timeout: 3000 });
});

test("native compaction events replace the live draft with compaction progress and then resume waiting", async ({ page }) => {
  await capturePiStreams(page);
  await mockRunningSession(page);
  const activity = page.getByRole("status", { name: "Agent activity" });
  for (const prefix of ["", "auto_"]) {
    await emitPiEvent(page, { type: "agent_start" });
    await emitPiEvent(page, { type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "Old live draft" }] } });
    await expect(page.getByText("Old live draft", { exact: true })).toBeVisible();
    await emitPiEvent(page, { type: `${prefix}compaction_start` });
    await expect(activity).toHaveText("Compacting context...");
    await expect(page.getByText("Old live draft", { exact: true })).toHaveCount(0);
    await emitPiEvent(page, { type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "Late pre-compaction draft" }] } });
    await emitPiEvent(page, { type: "context_recovery", isCompacting: true, progress: { status: "running", phase: "summarizing", startedAt: 1, updatedAt: 2, totalBytes: 1000, completedBytes: 800, segmentsCompleted: 4 } });
    await expect(activity).toHaveText("Compacting context · 80% saved · segment 5");
    for (const outputChars of [1200, 1500]) {
      await emitPiEvent(page, { type: "context_recovery", isCompacting: true, progress: { status: "running", phase: "summarizing", startedAt: 1, updatedAt: 3, totalBytes: 1000, completedBytes: 800, segmentsCompleted: 4, requestStage: "receiving_summary", outputChars } });
      await expect(activity).toHaveText(`Compacting context · 80% saved · segment 5 · ${outputChars.toLocaleString("en-US")} chars received`);
    }
    await emitPiEvent(page, { type: `${prefix}compaction_end`, aborted: false });
    await expect(activity).toHaveText("Waiting for model...");
    await expect(page.getByText("Late pre-compaction draft", { exact: true })).toHaveCount(0);
  }
});

test("Pi submits a prompt while its event stream is still connecting", async ({ page }) => {
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  let releaseStream = () => {};
  const streamGate = new Promise<void>((resolve) => { releaseStream = resolve; });
  let streamRequested = false;
  await page.route(`**/api/agent/${session.id}/events`, async (route) => {
    streamRequested = true;
    await streamGate;
    await route.fulfill({
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      body: `data: ${JSON.stringify({ type: "connected", sessionId: session.id })}\n\n`,
    });
  });

  try {
    const input = page.getByPlaceholder("Message… Type / for commands, @ for files");
    await input.fill("Run this in the background");
    await input.press("Enter");
    await expect.poll(() => streamRequested, { timeout: 3_000 }).toBe(true);
    await expect.poll(() => agentPosts.some((post) => post.type === "prompt"), { timeout: 3_000 }).toBe(true);
  } finally {
    releaseStream();
  }
});

test("an idle Pi question is visible and answerable on a newly opened device", async ({ page }) => {
  const request = { type: "extension_ui_request", id: "question-1", method: "confirm", title: "Continue?", message: "Approve this step" };
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false, pendingUiRequests: [request] });
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Approve this step");
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await expect.poll(() => agentPosts.find((post) => post.type === "extension_ui_response"))
    .toMatchObject({ id: "question-1", confirmed: true });
});

test("a Pi multi-select question renders separate ordered choices and submits in option order", async ({ page }) => {
  const request = {
    type: "extension_ui_request", id: "multi-question", method: "input", placeholder: "1,3",
    title: "[部署范围] 首期覆盖哪些操作？\n\n1. 注入 (Recommended) — 修改 Shadow 地址。\n2. 全量发布 — 发布 Lua 资源。\n3. 一致性检查 — 只读检查。\n\nEnter the numbers of all that apply, comma-separated.",
  };
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false, pendingUiRequests: [request] });
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("checkbox")).toHaveCount(3);
  await expect(dialog).not.toContainText("Enter the numbers");
  await dialog.getByRole("checkbox", { name: /3\. 一致性检查/ }).check();
  await dialog.getByRole("checkbox", { name: /1\. 注入/ }).check();
  await dialog.getByRole("button", { name: "Submit", exact: true }).click();
  await expect.poll(() => agentPosts.find((post) => post.type === "extension_ui_response"))
    .toMatchObject({ id: "multi-question", value: "1,3" });
});

test("a Pi question can be collapsed to read the plan without losing selected answers", async ({ page }) => {
  const request = {
    type: "extension_ui_request", id: "read-plan-question", method: "input", placeholder: "1,3",
    title: "[部署范围] 选择？\n\n1. 注入 — 修改地址\n2. 全量发布 — 发布资源\n3. 检查 — 只读检查\n\nEnter numbers",
  };
  const { agentPosts } = await mockRunningSession(page, undefined, { pendingUiRequests: [request] });
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("checkbox", { name: /3\. 检查/ }).check();
  await dialog.getByRole("checkbox", { name: /1\. 注入/ }).check();
  await dialog.getByRole("button", { name: "View conversation", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const pending = page.getByRole("region", { name: "Pending question" });
  await expect(pending).toContainText("Waiting for your answer");
  // The history must receive pointer input instead of being covered by a backdrop.
  await page.getByText("Working on it", { exact: true }).click();
  assertPostedTypes(agentPosts.filter((post) => post.type !== "get_tools"), []);
  await pending.getByRole("button", { name: "Continue answering", exact: true }).click();
  await expect(dialog.getByRole("checkbox", { name: /1\. 注入/ })).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: /3\. 检查/ })).toBeChecked();
  await dialog.getByRole("button", { name: "Submit", exact: true }).click();
  await expect.poll(() => agentPosts.find((post) => post.type === "extension_ui_response"))
    .toMatchObject({ id: "read-plan-question", value: "1,3" });
});

test("Escape collapses a Pi question and preserves its draft without cancelling or aborting", async ({ page }) => {
  const request = { type: "extension_ui_request", id: "draft-question", method: "input", title: "Your deployment plan?", placeholder: "Describe the plan" };
  const { agentPosts } = await mockRunningSession(page, undefined, { pendingUiRequests: [request] });
  const dialog = page.getByRole("dialog");
  await dialog.getByPlaceholder("Describe the plan").fill("先检查，再发布");
  await dialog.getByPlaceholder("Describe the plan").press("Escape");
  await expect(dialog).toHaveCount(0);
  assertPostedTypes(agentPosts.filter((post) => post.type !== "get_tools"), []);
  await page.getByRole("button", { name: "Continue answering", exact: true }).click();
  await expect(dialog.getByPlaceholder("Describe the plan")).toHaveValue("先检查，再发布");
  await dialog.getByRole("button", { name: "Submit", exact: true }).click();
  await expect.poll(() => agentPosts.find((post) => post.type === "extension_ui_response"))
    .toMatchObject({ id: "draft-question", value: "先检查，再发布" });
});

test("asking a malformed question again cancels its questionnaire and requests regeneration", async ({ page }) => {
  const request = { type: "extension_ui_request", id: "bad-question", method: "input", placeholder: "1,3", title: "[部署范围] 选择？\n\n1. 注入 — 地址\n2. 一���性检查 — 检查\n\nEnter numbers" };
  const { agentPosts } = await mockRunningSession(page, undefined, { pendingUiRequests: [request] });
  await page.getByRole("dialog").getByRole("button", { name: "Ask again", exact: true }).click();
  await expect.poll(() => agentPosts.filter((post) => post.type === "steer" || post.type === "extension_ui_response"))
    .toEqual([
      { type: "steer", message: "这组询问中出现了乱码，请重新生成文字完整、选项顺序清晰的询问，然后再让我选择。不要将本次取消视为任何选项或操作的确认。" },
      { type: "extension_ui_response", id: "bad-question", cancelled: true },
    ]);
});

test("a Pi editor question does not submit or collapse while Chinese IME is composing", async ({ page }) => {
  const request = { type: "extension_ui_request", id: "editor-question", method: "editor", title: "Edit the plan", prefill: "先检查" };
  const { agentPosts } = await mockRunningSession(page, undefined, { pendingUiRequests: [request] });
  const dialog = page.getByRole("dialog", { name: "Edit the plan" });
  const editor = dialog.getByRole("textbox");
  await editor.evaluate((element) => {
    element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true, bubbles: true, cancelable: true }));
    element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }));
  });
  await expect(dialog).toBeVisible();
  assertPostedTypes(agentPosts.filter((post) => post.type !== "get_tools"), []);
  await editor.evaluate((element) => element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  await dialog.getByRole("button", { name: "Submit", exact: true }).click();
  await expect.poll(() => agentPosts.find((post) => post.type === "extension_ui_response"))
    .toMatchObject({ id: "editor-question", value: "先检查" });
});

test("Esc closes Settings without stopping the running agent", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "the project rail Settings button is desktop-only");
  const { agentPosts } = await mockRunningSession(page);
  await page.getByRole("button", { name: "Settings" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Status & indicators" }).click();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.waitForTimeout(300);
  expect(agentPosts.filter((body) => body.type === "abort")).toEqual([]);
});

test("Esc closes a context menu without stopping the running agent", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "the TianForge app menu is desktop-only");
  const { agentPosts } = await mockRunningSession(page);
  await page.getByRole("button", { name: "TianForge app menu" }).click();
  const menu = page.getByRole("menu", { name: "TianForge menu" });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(page.getByText("Working on it", { exact: true })).toBeVisible();
  // Mount also fires a `get_tools` lookup for the running session; ignore it here.
  assertPostedTypes(agentPosts.filter((post) => post.type !== "get_tools"), []);
});

test("a failed models.json load shows the error and never saves an empty config", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "the project rail Settings button is desktop-only");
  const puts: string[] = [];
  await page.route("**/api/models-config", (route) => {
    if (route.request().method() === "PUT") { puts.push(route.request().postData() ?? ""); return route.fulfill({ json: { success: true } }); }
    return route.fulfill({ status: 500, json: { error: "/home/u/.pi/agent/models.json is not valid JSON (Unexpected end of JSON input). Fix or remove it, then reload." } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: "Models" }).click();
  await expect(dialog.getByRole("alert")).toContainText("is not valid JSON");
  await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
  expect(puts).toEqual([]);
});

test("switching settings sections warns about unsaved Models changes", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "the project rail Settings button is desktop-only");
  await page.route("**/api/models-config", (route) => route.request().method() === "GET"
    ? route.fulfill({ json: { providers: { openai: { api: "openai-completions" } } } })
    : route.fulfill({ json: { success: true } }));
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: "Models" }).click();
  await dialog.getByPlaceholder("provider-name").fill("openai-renamed");
  await dialog.getByRole("button", { name: "Rename" }).click();
  let confirmShown = false;
  page.once("dialog", (d) => { confirmShown = true; void d.dismiss(); });
  await dialog.getByRole("button", { name: "Appearance" }).click();
  expect(confirmShown).toBe(true);
  await expect(dialog.getByRole("button", { name: "Models" })).toHaveClass(/is-active/);
});

test("deleting a provider asks for confirmation first", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "the project rail Settings button is desktop-only");
  await page.route("**/api/models-config", (route) => route.request().method() === "GET"
    ? route.fulfill({ json: { providers: { openai: { api: "openai-completions" } } } })
    : route.fulfill({ json: { success: true } }));
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: "Models" }).click();
  await expect(dialog.getByPlaceholder("provider-name")).toHaveValue("openai");
  page.once("dialog", (d) => void d.dismiss());
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect(dialog.getByPlaceholder("provider-name")).toHaveValue("openai");
});

test("shows a sign-in prompt when the login expires and clears it after signing in", async ({ page }) => {
  let authenticated = true;
  await page.route("**/api/auth/session", (route) => route.fulfill({ json: { authenticated, passwordRequired: true } }));
  await page.goto("/");
  await expect(page.getByText("Get Started")).toBeVisible();

  authenticated = false;
  await page.evaluate(() => fetch("/api/sessions?probe=1"));
  // Next serves this route; force the 401 an expired cookie would get.
  await page.route("**/api/sessions?probe=2", (route) => route.fulfill({ status: 401, json: { error: "authentication required" } }));
  await page.evaluate(() => fetch("/api/sessions?probe=2"));
  const notice = page.getByRole("alertdialog", { name: "Signed out" });
  await expect(notice).toBeVisible();
  await expect(notice).toBeFocused();
  await expect(notice.getByRole("link", { name: "Sign in" })).toHaveAttribute("target", "_blank");

  authenticated = true;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(notice).toBeHidden();
});

test("a 401 while still signed in does not show the sign-in prompt", async ({ page }) => {
  await page.route("**/api/auth/session", (route) => route.fulfill({ json: { authenticated: true, passwordRequired: true } }));
  await page.route("**/api/skills/updates*", (route) => route.fulfill({ status: 401, json: { error: "GitHub token rejected" } }));
  await page.goto("/");
  await page.evaluate(() => fetch("/api/skills/updates?x=1"));
  await page.waitForTimeout(300);
  await expect(page.getByRole("alertdialog", { name: "Signed out" })).toHaveCount(0);
});

test("a failed steer keeps the message and shows why", async ({ page }) => {
  // The mobile "Install TianForge" prompt sits fixed over the chat input's
  // Steer/Follow-up buttons; dismiss it up front like a returning user would.
  await page.addInitScript(() => window.sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  let failSteer = true;
  const { agentPosts } = await mockRunningSession(page, (body) => (
    body.type === "steer" && failSteer ? { status: 409, json: { error: "agent is compacting" } } : null
  ));
  const input = page.getByPlaceholder("Add to this turn, or queue for the next…");
  await input.fill("use the staging database instead");
  await page.getByRole("button", { name: "Steer" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Not sent: agent is compacting" })).toBeVisible();
  await expect(input).toHaveValue("use the staging database instead");

  failSteer = false;
  await page.getByRole("button", { name: "Steer" }).click();
  await expect(input).toHaveValue("");
  await expect(page.getByText("Not sent: agent is compacting")).toBeHidden();
  await expect.poll(() => agentPosts.filter((body) => body.type === "steer").length).toBe(2);
});

/** On mobile, the reasoning-level control lives behind a collapsed
 * "More controls" menu; open it first so the same test steps work on both. */
async function openMobileControlsIfNeeded(page: Page, testInfo: { project: { name: string } }) {
  if (!testInfo.project.name.startsWith("mobile")) return;
  await page.getByRole("button", { name: "More controls" }).click();
}

test("a failed Stop shows why and leaves the agent running", async ({ page }, testInfo) => {
  // The mobile "Install TianForge" prompt sits fixed over the "More controls"
  // toggle; dismiss it up front like a returning user would.
  await page.addInitScript(() => window.sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  const { agentPosts } = await mockRunningSession(page, (body) => {
    if (body.type === "abort") return { status: 500, json: { error: "agent runtime unreachable" } };
    return null;
  });
  await openMobileControlsIfNeeded(page, testInfo);
  await page.getByTitle("Stop agent").click();
  await expect(page.getByText("Could not stop the agent: agent runtime unreachable")).toBeVisible();
  // Mount also fires a `get_tools` lookup for the running session; ignore it here.
  assertPostedTypes(agentPosts.filter((post) => post.type !== "get_tools"), ["abort"]);
});

test("a failed Fork shows why", async ({ page }) => {
  const messages = [
    { role: "user", content: "Start the task", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "Working on it" }], stopReason: "stop", timestamp: 2 },
    { role: "user", content: "Second question", timestamp: 3 },
    { role: "assistant", content: [{ type: "text", text: "Second answer" }], stopReason: "stop", timestamp: 4 },
  ];
  const entryIds = ["user-1", "assistant-1", "user-2", "tip"];
  await mockRunningSession(page, (body) => {
    if (body.type === "fork") return { status: 500, json: { error: "disk full" } };
    return null;
  }, { busy: false, messages, entryIds });
  // Forking the very first user message is not offered, so hover the second one.
  await page.getByText("Second question").first().hover();
  await page.getByTitle("New session — creates an independent copy from here").click();
  await expect(page.getByText("Could not create a new session: disk full")).toBeVisible();
});

test("reasoning can change during a run without stopping or restarting the task", async ({ page }, testInfo) => {
  await page.addInitScript(() => window.sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  const { agentPosts } = await mockRunningSession(page);
  await openMobileControlsIfNeeded(page, testInfo);
  const control = page.getByRole("button", { name: "Change reasoning level", exact: true });
  await expect(control).toBeEnabled();
  await control.click();
  await expect(page.getByRole("note")).toContainText("Changes apply to the next model request");
  await page.getByRole("option", { name: "low", exact: true }).click();
  await expect(control).toHaveAttribute("title", "Change reasoning level: low (next model request)");
  await expect(page.getByText("Reasoning level set to low. It applies to the next model request; the current request continues with its existing setting.", { exact: true })).toBeVisible();
  assertPostedTypes(agentPosts.filter((post) => ["set_thinking_level", "abort", "prompt"].includes(String(post.type))), ["set_thinking_level"]);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
});

test("a failed reasoning-level change rolls back to the previous level", async ({ page }, testInfo) => {
  // The mobile "Install TianForge" prompt sits fixed over the "More controls"
  // toggle; dismiss it up front like a returning user would.
  await page.addInitScript(() => window.sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await mockRunningSession(page, (body) => {
    if (body.type === "set_thinking_level") return { status: 500, json: { error: "session busy" } };
    return null;
  }, { busy: false });
  await openMobileControlsIfNeeded(page, testInfo);
  await page.getByRole("button", { name: "Change reasoning level" }).click();
  await page.getByRole("option", { name: "high", exact: true }).click();
  await expect(page.getByText("Could not change the reasoning level: session busy")).toBeVisible();
  await expect(page.getByRole("button", { name: "Change reasoning level" })).toHaveAttribute("title", "Change reasoning level: medium");
});

test("a stale reasoning-level failure does not roll back a newer, already-applied change", async ({ page }, testInfo) => {
  // The mobile "Install TianForge" prompt sits fixed over the "More controls"
  // toggle; dismiss it up front like a returning user would.
  await page.addInitScript(() => window.sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await mockRunningSession(page, undefined, { busy: false });
  // Override the agent-command route (registered after the fixture's own, so
  // it runs first): the first `set_thinking_level` call is held open until the
  // test releases it, then fails; every later call succeeds immediately. This
  // simulates a slow request for an earlier change losing the race to a
  // faster, newer one.
  let releaseFirstFailure = () => {};
  const firstFailureGate = new Promise<void>((resolve) => { releaseFirstFailure = () => resolve(); });
  let setThinkingLevelCalls = 0;
  await page.route(`**/api/agent/${session.id}`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON() as Record<string, unknown>;
    if (body.type !== "set_thinking_level") return route.fallback();
    setThinkingLevelCalls += 1;
    if (setThinkingLevelCalls === 1) {
      await firstFailureGate;
      return route.fulfill({ status: 500, json: { error: "stale failure" } });
    }
    return route.fulfill({ json: { success: true, data: [] } });
  });
  await openMobileControlsIfNeeded(page, testInfo);
  await page.getByRole("button", { name: "Change reasoning level" }).click();
  await page.getByRole("option", { name: "high", exact: true }).click();
  // The "high" request is now pending (gated); switch again before it resolves.
  await page.getByRole("button", { name: "Change reasoning level" }).click();
  await page.getByRole("option", { name: "low", exact: true }).click();
  await expect(page.getByRole("button", { name: "Change reasoning level" })).toHaveAttribute("title", "Change reasoning level: low");

  // Now let the stale "high" request fail; it must not roll back the newer "low" value.
  releaseFirstFailure();
  await expect(page.getByText("Could not change the reasoning level: stale failure")).toBeVisible();
  await expect(page.getByRole("button", { name: "Change reasoning level" })).toHaveAttribute("title", "Change reasoning level: low");
});

test("a failed branch switch rolls back to the previous branch", async ({ page }) => {
  const tree = [{
    entry: { id: "user-1", parentId: null, timestamp: "2026-09-27T00:00:00.000Z", type: "message", message: { role: "user", content: "Start the task" } },
    children: [
      { entry: { id: "branch-a", parentId: "user-1", timestamp: "2026-09-27T00:00:10.000Z", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Branch A reply" }] } }, children: [] },
      { entry: { id: "tip", parentId: "user-1", timestamp: "2026-09-27T00:00:20.000Z", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Working on it" }] } }, children: [] },
    ],
  }];
  await mockRunningSession(page, (body) => {
    if (body.type === "navigate_tree") return { status: 500, json: { error: "session busy" } };
    return null;
  }, { tree, leafId: "tip" });
  await page.getByRole("button", { name: "Branches" }).click();
  await page.getByText("Branch A reply").click();
  await expect(page.getByText("Could not switch branch: session busy")).toBeVisible();
  // Close the branch dropdown so its own "Working on it" list entry doesn't
  // make the message-pane text ambiguous.
  await page.getByRole("button", { name: "Branches" }).click();
  await expect(page.getByText("Working on it")).toBeVisible();
});

test("a stale branch-switch failure does not roll back a newer, already-applied branch", async ({ page }) => {
  const tree = [{
    entry: { id: "user-1", parentId: null, timestamp: "2026-09-27T00:00:00.000Z", type: "message", message: { role: "user", content: "Start the task" } },
    children: [
      { entry: { id: "branch-a", parentId: "user-1", timestamp: "2026-09-27T00:00:10.000Z", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Branch A reply" }] } }, children: [] },
      { entry: { id: "branch-b", parentId: "user-1", timestamp: "2026-09-27T00:00:15.000Z", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Branch B reply" }] } }, children: [] },
      { entry: { id: "tip", parentId: "user-1", timestamp: "2026-09-27T00:00:20.000Z", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Working on it" }] } }, children: [] },
    ],
  }];
  await mockRunningSession(page, undefined, {
    tree, leafId: "tip",
    contextRespond: (url) => url.searchParams.get("leafId") === "branch-b" ? { status: 200, json: { context: {
      messages: [
        { role: "user", content: "Start the task", timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "Branch B reply" }], stopReason: "stop", timestamp: 2 },
      ],
      entryIds: ["user-1", "branch-b"],
      thinkingLevel: "medium",
      model: { provider: "openai-codex", modelId: "gpt-5.6-sol" },
    } } } : null,
  });
  // Override the agent-command route (registered after the fixture's own, so
  // it runs first): the first `navigate_tree` call (for branch-a) is held
  // open until the test releases it, then fails; every later call succeeds
  // immediately. Simulates a slow branch switch losing the race to a faster,
  // newer one.
  let releaseFirstFailure = () => {};
  const firstFailureGate = new Promise<void>((resolve) => { releaseFirstFailure = () => resolve(); });
  let navigateCalls = 0;
  await page.route(`**/api/agent/${session.id}`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON() as Record<string, unknown>;
    if (body.type !== "navigate_tree") return route.fallback();
    navigateCalls += 1;
    if (navigateCalls === 1) {
      await firstFailureGate;
      return route.fulfill({ status: 500, json: { error: "stale failure" } });
    }
    return route.fulfill({ json: { success: true, data: [] } });
  });

  await page.getByRole("button", { name: "Branches" }).click();
  await page.getByText("Branch A reply").click();
  // branch-a's navigate_tree request is now pending (gated); the dropdown
  // stays open after a selection, so pick branch-b before it resolves.
  await page.getByText("Branch B reply").click();
  await expect(page.getByText("Branch B reply").first()).toBeVisible();

  // Now let the stale branch-a navigate_tree call fail; it must not roll back
  // the newer branch-b switch.
  releaseFirstFailure();
  await expect(page.getByText("Could not switch branch: stale failure")).toBeVisible();
  // Close the branch dropdown so its own list entries don't make the
  // message-pane text ambiguous.
  await page.getByRole("button", { name: "Branches" }).click();
  await expect(page.getByText("Branch B reply").first()).toBeVisible();
});

test("a failed 'load earlier messages' shows one notice and does not auto-retry", async ({ page }) => {
  let olderRequestCount = 0;
  await mockRunningSession(page, undefined, {
    page: { hasMore: true, beforeEntryId: "user-1" },
    contextRespond: (url) => {
      if (!url.searchParams.has("beforeEntryId")) return null;
      olderRequestCount += 1;
      return { status: 500, json: { error: "disk read failed" } };
    },
  });
  // The chat auto-scrolls to the bottom on mount, so the "load earlier" sentinel
  // starts out of view; scroll the message pane to the top to bring it into
  // view and fire the IntersectionObserver, the same way a user scrolling up
  // through history would.
  const sentinel = page.getByText("Scroll up to load earlier messages");
  // On a tall viewport the observer may already have requested the page.
  await expect(sentinel.or(page.getByText("Could not load earlier messages: disk read failed"))).toBeVisible();
  await page.evaluate(() => {
    document.querySelector(".flex-1.overflow-y-auto.pt-4")?.scrollTo({ top: 0 });
  });
  await expect(page.getByText("Could not load earlier messages: disk read failed")).toBeVisible();
  // The sentinel stays in view the whole time (the failure doesn't change the
  // list), but the observer must not keep re-firing the same failing request;
  // it now offers an explicit retry instead.
  const retryButton = page.getByRole("button", { name: "Retry loading earlier messages" });
  await expect(retryButton).toBeVisible();
  await page.waitForTimeout(500);
  expect(olderRequestCount).toBe(1);
  expect(await page.getByText("Could not load earlier messages: disk read failed").count()).toBe(1);

  // The user can still retry explicitly, which does fire a new request.
  await retryButton.click();
  await expect.poll(() => olderRequestCount).toBe(2);
});

/** Mocks used by e2e/app-shell.spec.ts's Codex chat test to drive a running thread. */
async function mockStatusStream(page: Page, frames: Array<Record<string, unknown>>) {
  await page.route("**/api/agent/running/events", (route) => route.fulfill({
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
    body: frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
  }));
}

// Codex and Claude chat event streams are driven from the test through window.__codexStreams.
async function fakeCodexStreams(page: Page) {
  await page.addInitScript(() => {
    const RealEventSource = window.EventSource;
    class FakeEventSource extends EventTarget {
      static CONNECTING = 0; static OPEN = 1; static CLOSED = 2;
      readyState = 0; url: string;
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      constructor(url: string) {
        super();
        this.url = url;
        ((window as unknown as { __codexStreams: FakeEventSource[] }).__codexStreams ??= []).push(this);
        setTimeout(() => { this.readyState = 1; this.onopen?.(new Event("open")); }, 0);
      }
      emit(data: unknown) { this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) })); }
      close() { this.readyState = 2; }
      fail() { this.readyState = 2; this.onerror?.(new Event("error")); }
    }
    window.EventSource = function (url: string | URL, init?: EventSourceInit) {
      return /\/api\/(codex|claude)\/chat\//.test(String(url)) ? new FakeEventSource(String(url)) : new RealEventSource(url, init);
    } as unknown as typeof EventSource;
    Object.assign(window.EventSource, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
  });
}
async function emitCodexEvent(page: Page, event: Record<string, unknown>) {
  await page.evaluate((data) => {
    const streams = (window as unknown as { __codexStreams: Array<{ emit(data: unknown): void }> }).__codexStreams;
    streams.at(-1)?.emit(data);
  }, event);
}

/** A resumable Codex session "Queue test"; records every POST to its chat endpoint. */
async function mockResumableCodexChat(page: Page, id: string) {
  await fakeCodexStreams(page);
  await page.route("**/api/sessions", async (route) => route.fulfill({ json: { sessions: [{
    id: "pi-session", path: "/tmp/pi-web-e2e/session.jsonl", cwd: "/tmp/pi-web-e2e", projectRoot: "/tmp/pi-web-e2e",
    created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 1, firstMessage: "test",
  }], runningSessionIds: [] } }));
  await page.route("**/api/cwd/validate", async (route) => route.fulfill({ json: { success: true, cwd: "/tmp/pi-web-e2e" } }));
  await page.route("**/api/terminals?*", async (route) => route.fulfill({ json: { cwd: "/tmp/pi-web-e2e", terminals: [], stats: null } }));
  await mockStatusStream(page, [
    { type: "running", runningSessionIds: [] },
    { type: "terminals", terminals: [], limits: { running: 20, records: 100 } },
    { type: "codex_runtimes", runtimes: [] },
  ]);
  await page.route("**/api/project-scripts?*", async (route) => route.fulfill({ json: { scripts: [], runner: "npm" } }));
  await page.route("**/api/codex/models?*", async (route) => route.fulfill({ json: { result: { data: [] } } }));
  await page.route("**/api/codex/sessions?*", async (route) => route.fulfill({ json: { sessions: [{
    id, name: "Queue test", cwd: "/tmp/pi-web-e2e", updatedAt: "2026-08-03T00:00:00.000Z", lastUserMessage: "hi", archived: false, runtime: null,
  }], nextCursor: null } }));
  const sent: Array<Record<string, unknown>> = [];
  const control = { failNextSend: false, hold: Promise.resolve() };
  await page.route(`**/api/codex/chat/${id}*`, async (route) => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { thread: { thread: { id, turns: [] } }, history: [], events: [] } });
    const body = route.request().postDataJSON() as Record<string, unknown>;
    sent.push(body);
    await control.hold;
    if (control.failNextSend) { control.failNextSend = false; return route.fulfill({ status: 500, json: { error: "internal error" } }); }
    return route.fulfill({ status: 202, json: { turn: { turn: { id: "turn-2" } } } });
  });
  await page.goto("/");
  await page.getByRole("navigation", { name: "Sidebar modules" }).getByRole("button", { name: "Agents" }).click();
  await page.locator("button[aria-expanded]").filter({ hasText: "Codex" }).last().click();
  const chat = page.locator("section").filter({ hasText: "Codex Chat · Queue test" });
  const open = async () => {
    const manage = page.getByRole("button", { name: "Manage Queue test" });
    await manage.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await manage.click();
    await page.getByRole("menuitem", { name: "Open in Chat…" }).click();
    await page.getByRole("button", { name: "Resume in Chat" }).click();
    await expect(page.getByText("Codex Chat · Queue test")).toBeVisible();
    await expect(chat.getByPlaceholder("Message… Type / for commands, @ for files", { exact: true })).toBeVisible();
  };
  return { sent, control, chat, open };
}

test("Codex reloads an evicted event gap and reconnects at the runtime high-water mark", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "desktop agent sidebar test");
  const id = "66666666-6666-6666-6666-666666666666";
  const { chat, open } = await mockResumableCodexChat(page, id);
  // Development strict mode loads the history twice when the chat opens: count reloads from the reset on.
  let loads = 0, evicted = false;
  await page.route(`**/api/codex/chat/${id}*`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    loads++;
    return route.fulfill({ json: {
      thread: { thread: { id, turns: [] } },
      history: [{ role: "assistant", text: evicted ? "History recovered after eviction" : "Before eviction" }],
      events: [], runtime: { runtimeId: "run1", lastEventSeq: evicted ? 4000 : 1 },
    } });
  });
  await open();
  await expect(chat.getByText("Before eviction", { exact: true })).toBeVisible();
  const loadsBeforeReset = loads;
  evicted = true;
  await emitCodexEvent(page, { method: "codex/reset" });
  await expect(chat.getByText("History recovered after eviction", { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const streams = (window as unknown as { __codexStreams: Array<{ url: string }> }).__codexStreams;
    return new URL(streams.at(-1)!.url, location.href).searchParams.get("after");
  })).toBe("run1:4000");
  expect(loads).toBe(loadsBeforeReset + 1);
});

test("a queued Codex chat message survives a failed send and retries", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "desktop agent sidebar test");
  const { sent, control, chat, open } = await mockResumableCodexChat(page, "66666666-6666-6666-6666-666666666666");
  await open();

  await expect.poll(() => page.evaluate(() => (window as unknown as { __codexStreams?: unknown[] }).__codexStreams?.length ?? 0)).toBeGreaterThan(0);
  await emitCodexEvent(page, { method: "turn/started", params: { turn: { id: "turn-1" } }, piSeq: 1, piRuntime: "run1" });

  // 1. Queue a message while the turn runs.
  const running = chat.getByPlaceholder("Add to this turn, or queue for the next…");
  await running.fill("second task");
  await chat.getByRole("button", { name: "Queue" }).click();
  await expect(chat.getByText("1 queued")).toBeVisible();

  await chat.getByRole("button", { name: "Remove queued message 1" }).click();
  await chat.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(chat.getByText("1 queued")).toBeVisible();
  expect(sent).toHaveLength(0);

  // 2. While the head is in flight, only pending messages can be removed.
  for (const text of ["third task", "fourth task"]) {
    await running.fill(text);
    await chat.getByRole("button", { name: "Queue", exact: true }).click();
  }
  let release!: () => void;
  control.hold = new Promise<void>(resolve => { release = resolve; });
  control.failNextSend = true;
  await emitCodexEvent(page, { method: "turn/completed", params: { turn: { id: "turn-1", status: "completed", error: null } }, piSeq: 2, piRuntime: "run1" });
  try {
    await expect(chat.getByRole("button", { name: "Clear pending" })).toBeVisible();
    await expect(chat.getByRole("button", { name: "Remove queued message 1" })).toHaveCount(0);
    await chat.getByRole("button", { name: "Remove queued message 2" }).click();
    await expect(chat.locator(".agent-queue")).not.toContainText("third task");
    await chat.getByRole("button", { name: "Clear pending" }).click();
    await expect(chat.locator(".agent-queue-list li")).toHaveCount(1);
    await expect(chat.locator(".agent-queue-list")).toContainText("second task");
  } finally {
    release();
  }
  await expect(chat.getByRole("alert").filter({ hasText: "sending failed" })).toBeVisible();
  await expect(chat.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect.poll(() => sent.length).toBe(1);

  // 3. Retry with a succeeding endpoint clears the queue.
  await chat.getByRole("button", { name: "Retry" }).click();
  await expect(chat.locator(".agent-queue")).toHaveCount(0);
  await expect.poll(() => sent.length).toBe(2);
  expect(sent.map((body) => body.text)).toEqual(["second task", "second task"]);
});

test("a queue left in a closed Codex chat is paused when the chat is reopened", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "desktop agent sidebar test");
  const { sent, chat, open } = await mockResumableCodexChat(page, "88888888-8888-8888-8888-888888888888");
  await open();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __codexStreams?: unknown[] }).__codexStreams?.length ?? 0)).toBeGreaterThan(0);
  await emitCodexEvent(page, { method: "turn/started", params: { turn: { id: "turn-1" } }, piSeq: 1, piRuntime: "run1" });
  await chat.getByPlaceholder("Add to this turn, or queue for the next…").fill("stale task");
  await chat.getByRole("button", { name: "Queue" }).click();
  await expect(chat.getByText("1 queued")).toBeVisible();

  // Close the chat mid-turn, then reopen it with no turn running.
  await page.getByRole("button", { name: "Close Queue test" }).click();
  await expect(chat).toHaveCount(0);
  await open();
  await expect(chat.locator(".agent-queue")).toContainText("1 queued · paused");
  await page.waitForTimeout(500);
  expect(sent).toHaveLength(0);

  // Nothing is sent until Retry.
  await chat.getByRole("button", { name: "Retry" }).click();
  await expect.poll(() => sent.map((body) => body.text)).toEqual(["stale task"]);
  await expect(chat.locator(".agent-queue")).toHaveCount(0);
});

test("a message queued while a new Codex chat is being created is sent after its first turn", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "desktop agent sidebar test");
  const id = "77777777-7777-7777-7777-777777777777";
  await fakeCodexStreams(page);
  await page.route("**/api/sessions", async (route) => route.fulfill({ json: { sessions: [{
    id: "pi-session", path: "/tmp/pi-web-e2e/session.jsonl", cwd: "/tmp/pi-web-e2e", projectRoot: "/tmp/pi-web-e2e",
    created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 1, firstMessage: "test",
  }], runningSessionIds: [] } }));
  await page.route("**/api/cwd/validate", async (route) => route.fulfill({ json: { success: true, cwd: "/tmp/pi-web-e2e" } }));
  await page.route("**/api/terminals?*", async (route) => route.fulfill({ json: { cwd: "/tmp/pi-web-e2e", terminals: [], stats: null } }));
  await mockStatusStream(page, [
    { type: "running", runningSessionIds: [] },
    { type: "terminals", terminals: [], limits: { running: 20, records: 100 } },
    { type: "codex_runtimes", runtimes: [] },
  ]);
  await page.route("**/api/project-scripts?*", async (route) => route.fulfill({ json: { scripts: [], runner: "npm" } }));
  await page.route("**/api/codex/models?*", async (route) => route.fulfill({ json: { result: { data: [] } } }));
  await page.route("**/api/codex/sessions?*", async (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  // Creating the chat hangs until the test has queued a message.
  let finishCreate: () => void = () => undefined;
  const createHeld = new Promise<void>((resolve) => { finishCreate = resolve; });
  await page.route("**/api/codex/chat", async (route) => {
    await createHeld;
    return route.fulfill({ status: 201, json: { threadId: id, turn: { turn: { id: "turn-1" } } } });
  });
  const sent: Array<Record<string, unknown>> = [];
  await page.route(`**/api/codex/chat/${id}*`, async (route) => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { thread: { thread: { id, turns: [] } }, history: [], events: [] } });
    sent.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ status: 202, json: { turn: { turn: { id: "turn-2" } } } });
  });

  await page.goto("/");
  await page.getByRole("navigation", { name: "Sidebar modules" }).getByRole("button", { name: "Agents" }).click();
  await page.getByRole("button", { name: "New Codex chat" }).click();
  const chat = page.locator("section").filter({ hasText: "Codex Chat" });
  const composer = chat.getByPlaceholder("Message… Type / for commands, @ for files", { exact: true });
  await composer.fill("first task");
  await composer.press("Enter");

  // 1. While the chat is being created, queue a follow-up.
  const running = chat.getByPlaceholder("Add to this turn, or queue for the next…");
  await running.fill("second task");
  await chat.getByRole("button", { name: "Queue" }).click();
  await expect(chat.getByText("1 queued")).toBeVisible();

  // 2. The chat gets its thread id; the queue follows it.
  finishCreate();
  await expect.poll(() => page.evaluate((threadId) => (window as unknown as { __codexStreams?: { url: string }[] }).__codexStreams?.some((stream) => stream.url.includes(threadId)) ?? false, id)).toBe(true);
  await expect(chat.getByText("1 queued")).toBeVisible();
  expect(sent).toHaveLength(0);

  // 3. The first turn ends; the queued message is sent to the new thread.
  await emitCodexEvent(page, { method: "turn/completed", params: { turn: { id: "turn-1", status: "completed", error: null } }, piSeq: 1, piRuntime: "run1" });
  await expect.poll(() => sent.map((body) => body.text)).toEqual(["second task"]);
  await expect(chat.locator(".agent-queue")).toHaveCount(0);
});

test("a failed session delete keeps the session and says why", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "row actions appear on hover");
  const idle = { ...session, id: "idle-session", firstMessage: "Refactor the parser" };
  await page.route("**/api/sessions", (route) => route.fulfill({ json: { sessions: [idle], runningSessionIds: [] } }));
  await page.route("**/api/cwd/validate", (route) => route.fulfill({ json: { success: true, cwd: idle.cwd } }));
  await page.route(`**/api/sessions/${idle.id}`, (route) => {
    if (route.request().method() === "DELETE") return route.fulfill({ status: 409, json: { error: "session is running in another window" } });
    if (route.request().method() === "PATCH") return route.fulfill({ status: 500, json: { error: "disk full" } });
    return route.fallback();
  });
  await page.goto(`/?session=${idle.id}`);
  const row = page.getByText("Refactor the parser").first();
  await expect(row).toBeVisible();

  await deleteChat(page, "Refactor the parser");
  await expect(page.getByRole("alert").filter({ hasText: "Delete failed: session is running in another window" })).toBeVisible();
  await expect(page.getByText("Refactor the parser").first()).toBeVisible();

  await chatAction(page, "Refactor the parser", "Rename");
  await page.keyboard.type("New name");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "Rename failed: disk full" })).toBeVisible();
});

test("a failed session rename keeps the typed name and can retry", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "row actions appear on hover");
  const idle = { ...session, id: "idle-session", firstMessage: "Refactor the parser" };
  let patchCalls = 0;
  // Reflect the PATCH result back through the list endpoint (like the real
  // server) so a successful retry actually shows the saved name.
  await page.route("**/api/sessions", (route) => route.fulfill({ json: {
    sessions: [patchCalls > 1 ? { ...idle, name: "New name" } : idle],
    runningSessionIds: [],
  } }));
  await page.route("**/api/cwd/validate", (route) => route.fulfill({ json: { success: true, cwd: idle.cwd } }));
  await page.route(`**/api/sessions/${idle.id}`, (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    patchCalls += 1;
    return patchCalls === 1
      ? route.fulfill({ status: 500, json: { error: "disk full" } })
      : route.fulfill({ json: { success: true } });
  });
  await page.goto(`/?session=${idle.id}`);
  const row = page.getByText("Refactor the parser").first();
  await expect(row).toBeVisible();

  await chatAction(page, "Refactor the parser", "Rename");
  await page.keyboard.type("New name");
  await page.keyboard.press("Enter");
  const alert = page.getByRole("alert").filter({ hasText: "Rename failed: disk full" });
  await expect(alert).toBeVisible();
  const input = alert.locator("..").locator("input");
  await expect(input).toHaveValue("New name");

  // Retry: the same input (still holding "New name") is resubmitted, and this
  // time the PATCH succeeds.
  await input.evaluate((element) => element.setAttribute("data-rename-input", ""));
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-rename-input]")).toHaveCount(0);
  await expect(page.getByText("New name").first()).toBeVisible();
  expect(patchCalls).toBe(2);
});

test("a failed diff request shows the real error and can retry", async ({ page }) => {
  await mockRunningSession(page);

  let diffCalls = 0;
  await page.route("**/api/git/repositories*", (route) => route.fulfill({ json: { repositories: [
    { path: session.cwd, repositoryRoot: session.cwd, label: "pi-web-reliability", relativePath: "" },
  ] } }));
  await page.route("**/api/git/status*", (route) => route.fulfill({ json: {
    isGitRepository: true,
    repositoryRoot: session.cwd,
    branch: "main",
    files: [{ filePath: "src/app.ts", status: "modified", code: "M", indexStatus: " ", worktreeStatus: "M" }],
  } }));
  await page.route("**/api/git/diff*", (route) => {
    diffCalls += 1;
    return diffCalls === 1
      ? route.fulfill({ status: 401, json: { error: "authentication required" } })
      : route.fulfill({ json: { supported: true, patch: "@@ -1 +1 @@\n-a\n+b\n" } });
  });

  await page.getByRole("button", { name: "Show file panel" }).click();
  await page.getByRole("button", { name: "Open Git Review" }).click();
  await page.getByText("app.ts").click();
  await expect(page.getByText("Could not load diff")).toBeVisible();
  await expect(page.getByText("authentication required")).toBeVisible();
  await page.getByTitle("Try loading again").click();
  await expect(page.getByText("authentication required")).toHaveCount(0);
});

test("deleting a Claude session closes its open Chat tab", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("mobile"), "desktop agent sidebar test");
  const id = "99999999-9999-4999-8999-999999999999";
  const title = "Refactor the parser";
  await fakeCodexStreams(page);
  await page.route("**/api/sessions", async (route) => route.fulfill({ json: { sessions: [{
    id: "pi-session", path: "/tmp/pi-web-reliability/session.jsonl", cwd: "/tmp/pi-web-reliability", projectRoot: "/tmp/pi-web-reliability",
    created: "2026-08-03T00:00:00.000Z", modified: "2026-08-03T00:00:00.000Z", messageCount: 1, firstMessage: "test",
  }], runningSessionIds: [] } }));
  await page.route("**/api/cwd/validate", async (route) => route.fulfill({ json: { success: true, cwd: "/tmp/pi-web-reliability" } }));
  await page.route("**/api/terminals?*", async (route) => route.fulfill({ json: { cwd: "/tmp/pi-web-reliability", terminals: [], stats: null } }));
  await mockStatusStream(page, [
    { type: "running", runningSessionIds: [] },
    { type: "terminals", terminals: [], limits: { running: 20, records: 100 } },
    { type: "codex_runtimes", runtimes: [] },
    { type: "claude_runtimes", runtimes: [] },
  ]);
  await page.route("**/api/project-scripts?*", async (route) => route.fulfill({ json: { scripts: [], runner: "npm" } }));
  await page.route("**/api/claude/sessions?*", async (route) => route.fulfill({ json: { sessions: [{
    id, title, firstMessage: title, cwd: "/tmp/pi-web-reliability", gitBranch: null, createdAt: null, updatedAt: "2026-08-03T00:00:00.000Z", size: 2048, runtime: null,
  }], nextCursor: null } }));
  await page.route("**/api/claude/chat/commands?*", async (route) => route.fulfill({ json: { commands: [] } }));
  await page.route(`**/api/claude/chat/${id}?*`, async (route) => route.fulfill({ json: {
    session: { id, title }, history: [], cursor: null, events: [], runtime: null, terminal: null,
  } }));
  await page.route(`**/api/claude/sessions/${id}/delete`, async (route) => route.fulfill({ json: { session: { id, title } } }));

  await page.goto("/");
  await page.getByRole("navigation", { name: "Sidebar modules" }).getByRole("button", { name: "Agents" }).click();
  await page.locator("button[aria-expanded]").filter({ hasText: "Claude" }).last().click();
  await page.getByText(title, { exact: true }).click();
  const chat = page.locator("section").filter({ hasText: `Claude Chat · ${title}` });
  await expect(chat).toBeVisible();
  await expect(page.getByRole("tab", { name: new RegExp(title) })).toHaveCount(1);

  const manage = page.getByRole("button", { name: `Manage ${title}` });
  await manage.scrollIntoViewIfNeeded();
  await expect(manage).toBeVisible();
  await deleteChat(page, title);

  await expect(chat).toHaveCount(0);
  await expect(page.getByRole("tab", { name: new RegExp(title) })).toHaveCount(0);
});

test("refresh session retries a failed history read without resending the prompt", async ({ page }) => {
  let fail = false;
  const { agentPosts } = await mockRunningSession(page, undefined, {
    busy: false,
    detailRespond: () => fail ? { status: 503, json: {} } : null,
  });
  fail = true;
  await page.reload();
  const refresh = page.getByRole("button", { name: "Refresh session" });
  await expect(refresh).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy error" })).toBeVisible();
  await refresh.click();
  await expect(page.getByRole("alert").filter({ hasText: "HTTP 503" })).toBeVisible();
  fail = false;
  await refresh.click();
  await expect(page.getByText("Working on it", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "HTTP 503" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Copy error" })).toHaveCount(0);
  expect(agentPosts.filter(post => post.type === "prompt")).toHaveLength(0);
});

test("Pi sync marker distinguishes a pinned position and fetches the latest on demand", async ({ page }) => {
  await page.addInitScript((id) => {
    localStorage.setItem(`pi-web:active-leaf:${id}`, "1234abcd");
    localStorage.setItem(`pi-web:active-leaf:mode:${id}`, "pinned");
  }, session.id);
  await mockRunningSession(page, undefined, { busy: false, detailRespond: (url) => {
    const latest = !url.searchParams.has("leafId") || url.searchParams.get("leafId") === "5678efab";
    const leafId = latest ? "5678efab" : "1234abcd";
    return { status: 200, json: {
      sessionId: session.id, filePath: session.path, leafId, latestLeafId: "5678efab", tree: [],
      modified: session.modified, size: 200, agentState: { running: false },
      context: { entryIds: ["u1", leafId], messages: [
        { role: "user", content: "Start the task", timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: latest ? "New answer" : "Working on it" }], stopReason: "stop", timestamp: 2 },
      ] },
    } };
  } });
  const marker = page.getByRole("group", { name: "Session sync" });
  await expect(marker).toContainText("History");
  await expect(marker).toContainText("1234abcd");
  await expect(marker).toContainText("5678efab");
  await marker.getByRole("button", { name: "Show latest" }).click();
  await expect(page.getByText("New answer", { exact: true })).toBeVisible();
  await expect(marker).toContainText("Synced");
  await expect(marker).not.toContainText("1234abcd");
});

test("Pi sync marker reports a failed probe and catches up after a same-time append", async ({ page }) => {
  await page.clock.install();
  let offline = true;
  let size = 100;
  await page.route(`**/api/sessions/${session.id}/meta`, (route) => {
    if (offline) return route.fulfill({ status: 503, json: {} });
    size = 200;
    return route.fulfill({ json: { modified: session.modified, size } });
  });
  await mockRunningSession(page, undefined, { busy: false, detailRespond: () => {
    const leafId = size === 100 ? "initial" : "updated";
    return { status: 200, json: {
      sessionId: session.id, filePath: session.path, leafId, latestLeafId: leafId, tree: [],
      modified: session.modified, size, agentState: { running: false },
      context: { entryIds: ["u1", leafId], messages: [
        { role: "user", content: "Start the task", timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: size === 100 ? "Working on it" : "Caught up" }], stopReason: "stop", timestamp: 2 },
      ] },
    } };
  } });
  const marker = page.getByRole("group", { name: "Session sync" });
  await expect(marker).toContainText("initial");
  await page.clock.fastForward(16000);
  await expect(marker).toContainText("Check failed");
  offline = false;
  await page.clock.fastForward(16000);
  await expect(marker).toContainText("updated");
  await expect(marker).toContainText("Synced");
  await expect(page.getByText("Caught up", { exact: true })).toBeVisible();
});

test("Pi replaces a silent OPEN stream and fills the gap without a page reload", async ({ page }) => {
  await page.clock.install();
  await page.addInitScript((id) => {
    const Native = window.EventSource;
    const client = window as unknown as { piSockets: EventTarget[] };
    client.piSockets = [];
    class Socket extends EventTarget {
      readyState = 1;
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor() {
        super();
        client.piSockets.push(this);
        queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: '{"type":"connected"}' })));
      }
      close() { this.readyState = 2; }
    }
    window.EventSource = function (url: string | URL, options?: EventSourceInit) {
      return String(url).endsWith(`/api/agent/${id}/events`) ? new Socket() : new Native(url, options);
    } as unknown as typeof EventSource;
    Object.assign(window.EventSource, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
  }, session.id);
  let updated = false;
  await mockRunningSession(page, undefined, { busy: false, detailRespond: () => {
    const leafId = updated ? "after" : "before";
    return { status: 200, json: { sessionId: session.id, filePath: session.path, leafId, latestLeafId: leafId,
      tree: [], agentState: { running: false }, modified: session.modified, size: 100,
      context: { messages: [{ role: "user", content: "Start the task", timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: updated ? "Recovered answer" : "Working on it" }], timestamp: 2 }],
        entryIds: ["u", leafId] } } };
  } });
  await page.route(`**/api/sessions/${session.id}/meta`, (route) => route.fulfill({ json: { modified: session.modified, size: 100 } }));
  const count = () => page.evaluate(() => (window as unknown as { piSockets: EventTarget[] }).piSockets.length);
  const initial = await count();
  await page.clock.fastForward(25000);
  await page.evaluate(() => (window as unknown as { piSockets: EventTarget[] }).piSockets.at(-1)?.dispatchEvent(new Event("heartbeat")));
  await page.clock.fastForward(25000);
  expect(await count()).toBe(initial);
  updated = true;
  await page.clock.fastForward(17000);
  await expect.poll(count).toBe(initial + 1);
  await expect(page.getByText("Recovered answer", { exact: true })).toBeVisible();
});

test("phone reading history stays put during a background update and can jump back", async ({ page, isMobile }) => {
  test.skip(!isMobile, "phone reading control");
  let updated = false;
  await mockRunningSession(page, undefined, { busy: false, detailRespond: () => {
    const messages = Array.from({ length: updated ? 42 : 40 }, (_, index) => index % 2 === 0
      ? { role: "user", content: "Question " + index, timestamp: index }
      : { role: "assistant", content: [{ type: "text", text: index === 39 ? "Working on it" : "Reply " + index }], timestamp: index });
    const leafId = "id" + (messages.length - 1);
    return { status: 200, json: { sessionId: session.id, filePath: session.path, leafId, latestLeafId: leafId,
      tree: [], agentState: { running: false }, context: { messages, entryIds: messages.map((_, i) => "id" + i) } } };
  } });
  const pane = page.locator(".flex-1.overflow-y-auto.pt-4");
  await pane.evaluate((node) => {
    node.dispatchEvent(new Event("touchmove"));
    node.scrollTop = 180;
    node.dispatchEvent(new Event("scroll"));
  });
  const jump = page.getByRole("button", { name: /Jump to bottom/ });
  await expect(jump).toBeVisible();
  updated = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByRole("group", { name: "Session sync" })).toContainText("id41");
  await expect(jump).toBeVisible();
  await expect(page.getByText("Reply 41", { exact: true })).not.toBeInViewport();
  const anchor = await pane.evaluate(node => {
    const top = node.getBoundingClientRect().top;
    const item = Array.from(node.querySelectorAll<HTMLElement>("[data-entry-id]")).find(el => el.getBoundingClientRect().bottom > top)!;
    return { id: item.dataset.entryId, offset: item.getBoundingClientRect().top - top };
  });
  await page.reload();
  await expect(page.getByText("Reply 41", { exact: true })).toBeAttached();
  await expect.poll(() => pane.evaluate((node, saved) => {
    const item = node.querySelector('[data-entry-id="' + saved.id + '"]')!;
    return Math.abs(item.getBoundingClientRect().top - node.getBoundingClientRect().top - saved.offset);
  }, anchor)).toBeLessThan(15);
  await expect(jump).toBeVisible();
  await jump.tap();
  await expect(page.getByText("Reply 41", { exact: true })).toBeInViewport();
});

test("mobile running actions stay compact and normal sync has no retry warning", async ({ page, isMobile }, testInfo) => {
  test.skip(!isMobile, "Mobile composer");
  await page.setViewportSize({ width: 320, height: 740 });
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  const { agentPosts } = await mockRunningSession(page);
  const input = page.getByPlaceholder("Add to this turn, or queue for the next…");
  await input.fill("Next request");
  const marker = page.getByRole("group", { name: "Session sync" });
  await expect(marker).not.toContainText("Resync");
  await expect(marker.getByRole("button", { name: "Refresh session" })).toBeVisible();
  const steer = page.getByRole("button", { name: "Steer", exact: true });
  await expect(steer).toBeVisible();
  await expect(page.getByTitle("Stop agent")).toBeInViewport();
  expect((await input.boundingBox())!.width).toBeGreaterThan(150);
  await expect(page.getByText("Working on it", { exact: true })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("compact.png") });
  await steer.click({ delay: 600 });
  const menu = page.getByRole("dialog", { name: "Send options" });
  await expect(menu).toBeVisible();
  await expect(input).toHaveValue("Next request");
  await menu.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Send options" }).tap();
  await menu.getByRole("button", { name: /^Queue/ }).tap();
  await expect(input).toHaveValue("");
  expect(agentPosts.some(post => post.type === "follow_up" || post.type === "followUp")).toBeTruthy();
});

test("legacy node stays idle across comment heartbeats and size-less session details", async ({ page }) => {
  await page.clock.install();
  await page.route("**/api/home?capabilities=1", route => route.fulfill({ json: { home: "/tmp" } }));
  let details = 0;
  let probes = 0;
  await page.route(`**/api/sessions/${session.id}/meta`, route => {
    probes++;
    return route.fulfill({ json: { modified: session.modified, size: 100 } });
  });
  await page.addInitScript(() => {
    const Native = window.EventSource;
    const state = window as unknown as { opens: number };
    state.opens = 0;
    class Legacy extends EventTarget {
      readyState = 1;
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor() {
        super();
        state.opens++;
        queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: '{"type":"connected"}' })));
      }
      close() { this.readyState = 2; }
    }
    window.EventSource = function (url: string | URL, options?: EventSourceInit) {
      return String(url).includes("/api/agent/") ? new Legacy() : new Native(url, options);
    } as unknown as typeof EventSource;
    Object.assign(window.EventSource, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
  });
  await mockRunningSession(page, undefined, { busy: false, detailRespond: () => {
    details++;
    return { status: 200, json: { sessionId: session.id, filePath: session.path, leafId: "tip", tree: [],
      agentState: { running: false }, modified: session.modified,
      context: { messages: [{ role: "user", content: "Start the task", timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "Working on it" }], timestamp: 2 }], entryIds: ["u", "tip"] } } };
  } });
  const opens = () => page.evaluate(() => (window as unknown as { opens: number }).opens);
  const initial = await opens();
  const before = details;
  for (let i = 0; i < 3; i++) {
    const count = probes;
    await page.clock.fastForward(45_000);
    await expect.poll(() => probes).toBeGreaterThan(count);
  }
  expect(await opens()).toBe(initial);
  expect(details).toBe(before);
});

test("an unconfirmed Pi prompt restores its image and text without automatic resend", async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await mockRunningSession(page, undefined, { busy: false });
  let count = 0;
  await page.route(`**/api/agent/${session.id}`, route => {
    if (route.request().method() !== "POST" || route.request().postDataJSON().type !== "prompt") return route.fallback();
    count++;
    return count === 1 ? route.abort() : route.fulfill({ json: { success: true } });
  });
  const input = page.getByPlaceholder("Message… Type / for commands, @ for files");
  await input.fill("Check the image");
  await page.getByRole("button", { name: "Add to chat" }).click();
  const [picker] = await Promise.all([page.waitForEvent("filechooser"), page.getByText("Photos", { exact: true }).click()]);
  await picker.setFiles({ name: "pixel.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFNkAAAAASUVORK5CYII=", "base64") });
  await expect(page.locator('img[src^="blob:"], img[src^="data:image"]').first()).toBeVisible();
  await input.press("Enter");
  await expect(page.getByText("Unconfirmed", { exact: true })).toBeVisible();
  await expect(input).toHaveValue("Check the image");
  await expect(page.locator('img[src^="data:image"]').first()).toBeVisible();
  expect(count).toBe(1);
  await input.press("Enter");
  await expect(page.getByText("Accepted", { exact: true })).toBeVisible();
  expect(count).toBe(2);
});

test("mixed assistant text stays visible before a collapsed successful tool", async ({ page }) => {
  await mockRunningSession(page, undefined, { busy: false, entryIds: ["q", "a", "result", "tip"], messages: [
    { role: "user", content: "Start the task", timestamp: 1 },
    { role: "assistant", stopReason: "toolUse", timestamp: 2, content: [
      { type: "text", text: "Working on it" },
      { type: "toolCall", toolCallId: "inspect", toolName: "read", input: { path: "README.md" } },
    ] },
    { role: "toolResult", toolCallId: "inspect", toolName: "read", isError: false, content: [{ type: "text", text: "file contents" }], timestamp: 3 },
    { role: "assistant", stopReason: "stop", timestamp: 4, content: [{ type: "text", text: "Inspection complete" }] },
  ] });
  const details = page.getByRole("button", { name: /Process details · Read 1 file/ });
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText("Inspection complete", { exact: true })).toBeVisible();
  await details.click();
  await expect(page.locator(".message-steps")).not.toContainText("Working on it");
  await expect(page.getByText("Working on it", { exact: true })).toHaveCount(1);
});

test("reading a long reply resumes at the same paragraph after a width change", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 });
  const text = Array.from({ length: 40 }, (_, i) => "Paragraph " + i + " " + "A long line of text. ".repeat(8)).join("\n\n");
  await mockRunningSession(page, undefined, { busy: false, entryIds: ["q", "a", "tip"], messages: [
    { role: "user", content: "Start the task", timestamp: 1 },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text }], timestamp: 2 },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Working on it" }], timestamp: 3 },
  ] });
  const target = page.locator(".message-quote-source p").filter({ hasText: /^Paragraph 20 / });
  await target.evaluate(p => {
    const pane = p.closest(".overflow-y-auto.pt-4")!;
    pane.dispatchEvent(new Event("touchmove"));
    pane.scrollTop += p.getBoundingClientRect().top - pane.getBoundingClientRect().top + 8;
    pane.dispatchEvent(new Event("scroll"));
  });
  await expect(page.getByRole("button", { name: /Jump to bottom/ })).toBeVisible();
  await page.reload();
  await page.setViewportSize({ width: 560, height: 760 });
  await expect.poll(() => target.evaluate(p => Math.abs(p.getBoundingClientRect().top -
    p.closest(".overflow-y-auto.pt-4")!.getBoundingClientRect().top + 8))).toBeLessThan(4);
});

test("confirmed Pi deletion clears browser snapshots and saved text without touching another session",async ({page,isMobile})=>{
 test.skip(isMobile,"desktop session row");
 const idle={...session,id:"removed-session",firstMessage:"Delete fixture"};
 let deleted=false;
 await page.route("**/api/sessions",r=>r.fulfill({json:{sessions:deleted?[]:[idle],runningSessionIds:[]}}));
 await page.route("**/api/cwd/validate",r=>r.fulfill({json:{success:true,cwd:idle.cwd}}));
 await page.route("**/api/sessions/"+idle.id+"*",r=>{
   if(r.request().method()==="DELETE"){deleted=true;return r.fulfill({json:{ok:true}});}
   return r.fulfill({json:{sessionId:idle.id,tree:[],context:{messages:[],entryIds:[]},agentState:null}});
 });
 await page.goto("/?session="+idle.id);
 const row=page.getByText(idle.firstMessage).first();
 await expect(row).toBeVisible();
 const key="pi-web:saved-messages:v1:"+idle.cwd;
 await page.evaluate(({key,id})=>new Promise<void>((done,fail)=>{
   localStorage.setItem("history:side:"+id,"private");
   localStorage.setItem("pi-web:stash:v1:"+id,"private");
   const unsent=indexedDB.open("pi-web-unsent");
   unsent.onsuccess=()=>{
     const tx=unsent.result.transaction("messages","readwrite");
     for(const prefix of ["draft:", "draft:side:", "sending:", "shared:", "uploading:", "queue:"]) {
       tx.objectStore("messages").put("private",prefix+id);
     }
     tx.objectStore("messages").put("other","draft:keep");
     tx.oncomplete=()=>unsent.result.close();
   };
   localStorage.setItem(key,JSON.stringify([{conversation:id,text:"private"},{conversation:"keep",text:"other"}]));
   const req=indexedDB.open("pi-web-session-cache",1);
   req.onupgradeneeded=()=>req.result.createObjectStore("snapshots",{keyPath:"sessionId"});
   req.onerror=()=>fail(req.error);
   req.onsuccess=()=>{
     const tx=req.result.transaction("snapshots","readwrite");
     tx.objectStore("snapshots").put({sessionId:id,updatedAt:Date.now()});
     tx.oncomplete=()=>{req.result.close();done();};
   };
 }),{key,id:idle.id});
 await deleteChat(page, await page.locator(`[data-chat="${idle.id}"] strong`).innerText());
 await expect(row).toBeHidden();
 expect(deleted).toBeTruthy();
 expect(await page.evaluate(id=>new Promise((done,fail)=>{
   const req=indexedDB.open("pi-web-unsent");
   req.onerror=()=>fail(req.error);
   req.onsuccess=()=>{
     const keys=req.result.transaction("messages").objectStore("messages").getAllKeys();
     keys.onsuccess=()=>{
       req.result.close();
       done([keys.result.filter(key=>String(key).endsWith(id)),keys.result.includes("draft:keep"),
         localStorage.getItem("history:side:"+id),localStorage.getItem("pi-web:stash:v1:"+id)]);
     };
   };
 }),idle.id)).toEqual([[],true,null,null]);
 expect(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)!),key)).toEqual([{conversation:"keep",text:"other"}]);
 expect(await page.evaluate(id=>new Promise<boolean>((done,fail)=>{
   const req=indexedDB.open("pi-web-session-cache");
   req.onerror=()=>fail(req.error);
   req.onsuccess=()=>{
     const read=req.result.transaction("snapshots").objectStore("snapshots").get(id);
     read.onsuccess=()=>{req.result.close();done(!read.result);};
   };
 }),idle.id)).toBeTruthy();
});
