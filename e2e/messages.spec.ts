// One conversation, told by each agent in its own way: every chat has to show it the same.
import type { Page } from "@playwright/test";
import { expect, test } from "./support/test";
import { fakeCodexStreams } from "./support/chat-streams";
import { mockRunningSession, session } from "./support/mock-running-session";

type Engine = "Pi" | "Claude" | "Codex";
const ENGINES: Engine[] = ["Pi", "Claude", "Codex"];
const id = "11111111-1111-4111-8111-111111111111", { cwd } = session, file = `${cwd}/src/price.ts`;
const at = Date.parse("2026-09-27T10:20:00.000Z");
const PROMPT = "Round the **total** and run:\n\n- the type check\n- the tests";
const PATCH = `--- a/src/price.ts\n+++ b/src/price.ts\n@@ -1 +1 @@\n-export const total = sum;\n+export const total = Math.round(sum);\n`;
const ANSWER = "Working on it\n\nThe total is **rounded** now.\n\n```ts\nexport const total = Math.round(sum);\n```\n\n| Check | Result |\n| --- | --- |\n| Types | passed |\n| Tests | 1 failed |";

async function open(page: Page, engine: Engine, more: object[] = []) {
  await page.addInitScript(() => {
    // Each chat on a page of its own, without what the one before left.
    if (!sessionStorage.getItem("fresh")) { localStorage.clear(); sessionStorage.setItem("fresh", "1"); }
    sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1");
  });
  if (engine === "Pi") {
    const call = (toolCallId: string, toolName: string, input: object, more: object[] = []) => ({ role: "assistant", stopReason: "toolUse", timestamp: at + 1000, content: [...more, { type: "toolCall", toolCallId, toolName, input }] });
    const result = (toolCallId: string, toolName: string, text: string, more: object = {}) => ({ role: "toolResult", toolCallId, toolName, isError: false, content: [{ type: "text", text }], timestamp: at + 1000, ...more });
    const messages = [
      { role: "user", content: PROMPT, timestamp: at },
      call("read", "read", { path: file }, [{ type: "thinking", thinking: "The price module first." }]), result("read", "read", "export const total = sum;"),
      call("edit", "edit", { path: file }), result("edit", "edit", "Updated", { details: { patch: PATCH } }),
      call("types", "bash", { command: "npm run typecheck" }), result("types", "bash", "No errors"),
      call("tests", "bash", { command: "npm test" }), result("tests", "bash", "1 failed", { isError: true }),
      { role: "assistant", stopReason: "stop", timestamp: at + 60_000, content: [{ type: "text", text: ANSWER }] },
      ...more,
    ];
    await mockRunningSession(page, undefined, { busy: false, messages, entryIds: messages.map((_, index) => index === messages.length - 1 ? "tip" : `m${index}`) });
  } else {
    await fakeCodexStreams(page);
    const provider = engine.toLowerCase();
    for (const kind of ["codex", "claude"]) await page.route(`**/api/${kind}/sessions?*`, (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
    await page.route("**/api/codex/models?*", (route) => route.fulfill({ json: { result: { data: [] } } }));
    await page.route("**/api/claude/chat/commands?*", (route) => route.fulfill({ json: { commands: [] } }));
    const used = (tool: string, name: string, input: object) => ({ type: "assistant", uuid: `use-${tool}`, timestamp: new Date(at + 1000).toISOString(), piBlockIndex: 0, message: { id: `use-${tool}`, content: [{ type: "tool_use", id: tool, name, input }] } });
    const got = (tool: string, content: string, more: object = {}) => ({ type: "user", uuid: `got-${tool}`, timestamp: new Date(at + 1000).toISOString(), message: { content: [{ type: "tool_result", tool_use_id: tool, content, ...more }] } });
    await page.route(`**/api/${provider}/chat/${id}*`, (route) => route.fulfill({ json: engine === "Codex"
      ? { thread: { thread: { id, turns: [{ id: "turn", status: "completed", startedAt: at / 1000, completedAt: at / 1000 + 60, items: [
        { type: "userMessage", id: "u", text: PROMPT },
        { type: "reasoning", id: "r", summary: ["The price module first."], content: [] },
        { type: "commandExecution", id: "read", command: "cat src/price.ts", aggregatedOutput: "export const total = sum;", exitCode: 0, status: "completed" },
        { type: "fileChange", id: "edit", status: "completed", changes: [{ path: file, kind: { type: "update" }, diff: PATCH }] },
        { type: "commandExecution", id: "types", command: "npm run typecheck", aggregatedOutput: "No errors", exitCode: 0, status: "completed" },
        { type: "commandExecution", id: "tests", command: "npm test", aggregatedOutput: "1 failed", exitCode: 1, status: "failed" },
        { type: "agentMessage", id: "answer", text: ANSWER },
      ] }] } }, history: [], events: [] }
      : { session: { id, title: "Price" }, cursor: null, events: [], runtime: null, terminal: null, external: [], history: [
        { type: "user", uuid: "u", timestamp: new Date(at).toISOString(), message: { role: "user", content: PROMPT } },
        { type: "assistant", uuid: "r", timestamp: new Date(at + 1000).toISOString(), piBlockIndex: 0, message: { id: "r", content: [{ type: "thinking", thinking: "The price module first." }] } },
        used("read", "Read", { file_path: file }), got("read", "export const total = sum;"),
        used("edit", "Edit", { file_path: file, old_string: "export const total = sum;", new_string: "export const total = Math.round(sum);" }), { ...got("edit", "Updated"), recordedChange: { version: 1, path: file, kind: "modified", patch: PATCH } },
        used("types", "Bash", { command: "npm run typecheck" }), got("types", "No errors"),
        used("tests", "Bash", { command: "npm test" }), got("tests", "1 failed", { is_error: true }),
        { type: "assistant", uuid: "answer", timestamp: new Date(at + 60_000).toISOString(), piBlockIndex: 0, message: { id: "answer", content: [{ type: "text", text: ANSWER }] } },
      ] } }));
    await mockRunningSession(page, undefined, { busy: false });
    await page.evaluate(([provider, id, cwd]) => {
      const tab = `${provider}-chat:${id}`;
      localStorage.setItem(`pi-web:workspace-tabs:${encodeURIComponent(cwd)}`, JSON.stringify({ tabs: [{ id: tab, label: "Price", kind: `${provider}-chat`, sourceSessionId: id, cwd }], activeId: tab }));
    }, [provider, id, cwd]);
    await page.goto("/");
    await page.getByRole("tab", { name: "Price", exact: true }).click();
  }
  const chat = page.locator(engine === "Pi" ? ".pi-chat:visible" : ".agent-chat:visible");
  await expect(chat.getByText("1 failed").last()).toBeVisible({ timeout: 15_000 });
  return chat;
}

/** How the parts of a conversation look and where they are, from the edge of the message box. */
const looks = (page: Page) => page.evaluate(() => {
  const chat = [...document.querySelectorAll<HTMLElement>(".pi-chat, .agent-chat")].find((element) => element.checkVisibility())!;
  const { left, right } = chat.querySelector(".composer-box")!.getBoundingClientRect();
  const look = (selector: string) => {
    const element = [...chat.querySelectorAll<HTMLElement>(selector)].at(-1)!, box = element.getBoundingClientRect(), style = getComputedStyle(element);
    // The window beside Pi's minimap is narrower.
    return [selector, selector.endsWith("time") ? Math.round(right - box.right) : Math.round(box.left - left), Math.round(box.height), style.fontSize, style.color, style.backgroundColor, style.borderRadius].join(" ");
  };
  const below = (first: string, second: string) => Math.round([...chat.querySelectorAll(second)].at(-1)!.getBoundingClientRect().top - [...chat.querySelectorAll(first)].at(-1)!.getBoundingClientRect().bottom);
  return [...[".message-steps > button", ".tool-card", ".message.is-reply", ".message.is-reply .markdown-body", ".message.is-reply .message-actions", ".message.is-reply time", ".turn-changes"].map(look),
    `bubble ${getComputedStyle(chat.querySelector(".message-bubble")!).backgroundColor} ${chat.querySelector(".message-bubble")!.getBoundingClientRect().height}`,
    `gaps ${below(".message-steps", ".tool-card")} ${below(".tool-card", ".message.is-reply")} ${below(".message.is-reply", ".turn-changes")}`];
});

test("a turn with tools looks the same in every chat", async ({ context }, info) => {
  test.setTimeout(90_000);
  const seen: Partial<Record<Engine, string[]>> = {};
  for (const engine of ENGINES) {
    const page = await context.newPage(), chat = await open(page, engine);
    await expect(chat.getByText(/^(Sep 27|27 Sep)/)).toHaveCount(2);
    await expect(chat.locator(".turn-changes")).toBeVisible();
    // Colours of code arrive later, and only change colours.
    seen[engine] = await looks(page);
    await page.screenshot({ path: info.outputPath(`${engine}.png`) });

    await page.getByRole("button", { name: "Conversation display", exact: true }).first().click();
    const menu = page.getByRole("dialog", { name: "Conversation display" });
    await menu.getByRole("button", { name: "Detailed" }).click();
    await menu.getByRole("button", { name: "Close display settings" }).click();
    // Every step is open, on its own and without the input that its line already shows.
    await expect(chat.locator(".message-steps")).toHaveCount(0);
    await expect(chat.locator(".tool-card")).toHaveCount(4);
    await expect(chat.locator(".patch")).toContainText("Math.round");
    await expect(chat.locator(".tool-card").nth(2)).toHaveText(/^bash\s*npm run typecheck\s*No errors$/);
    await expect(chat.getByRole("button", { name: "Open file" })).toHaveCount(engine === "Codex" ? 1 : 2);
    await expect(chat.locator(".tool-card").nth(3)).toHaveAttribute("data-state", "failed");
    await page.screenshot({ path: info.outputPath(`${engine}-detailed.png`) });
    await page.close();
  }
  expect(seen.Claude).toEqual(seen.Pi);
  // Codex reads files with commands, so only the text of that line is another one.
  expect(seen.Codex).toEqual(seen.Pi);
});

test("a reply that grows in jumps stays in view until the reader goes up", async ({ page, isMobile }) => {
  test.skip(isMobile, "the wheel");
  const chat = await open(page, "Codex"), viewport = chat.locator(".agent-viewport"), latest = chat.getByRole("button", { name: "Latest" });
  const emit = (event: object) => page.evaluate((data) => (window as unknown as { __codexStreams: { emit(data: unknown): void }[] }).__codexStreams.at(-1)!.emit(data), event);
  await emit({ method: "turn/started", params: { turn: { id: "turn-2" } } });
  for (let step = 0; step < 12; step++) await emit({ method: "item/agentMessage/delta", params: { itemId: "long", delta: `${"A line of the reply.\n\n".repeat(8)}` } });
  const left = () => viewport.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight);
  await expect.poll(left).toBeLessThan(5);
  await expect(latest).toHaveCount(0);
  await viewport.hover();
  await page.mouse.wheel(0, -500);
  await expect(latest).toBeVisible();
  const before = await viewport.evaluate((element) => element.scrollTop);
  await emit({ method: "item/agentMessage/delta", params: { itemId: "long", delta: "More.\n\n".repeat(20) } });
  await page.waitForTimeout(400);
  expect(Math.abs(await viewport.evaluate((element) => element.scrollTop) - before)).toBeLessThan(5);
  await latest.click();
  await expect.poll(left).toBeLessThan(5);
});

test("Pi: folders cannot be opened as files, a long path is read in full, and commands of the user keep their distance", async ({ page }) => {
  const long = `${cwd}/src/features/checkout/components/summary/OrderSummaryWithDiscountsAndTaxes.tsx`;
  const chat = await open(page, "Pi", [
    { role: "bashExecution", command: "git status", output: "clean", exitCode: 0, timestamp: at + 61_000 },
    { role: "bashExecution", command: "git log", output: "one", exitCode: 0, timestamp: at + 62_000 },
    { role: "assistant", stopReason: "error", errorMessage: "stopped", timestamp: at + 63_000, content: [{ type: "toolCall", toolCallId: "ls", toolName: "ls", input: { path: `${cwd}/src` } }, { type: "toolCall", toolCallId: "far", toolName: "read", input: { path: long } }] },
  ]);
  const [first, second] = await Promise.all(["git status", "git log"].map((name) => chat.locator(".tool-card", { hasText: name }).boundingBox()));
  expect(second!.y - first!.y - first!.height).toBeGreaterThanOrEqual(10);
  await chat.getByRole("button", { name: /^ls/ }).click();
  await expect(chat.getByText("Running…")).toBeVisible();
  await expect(chat.getByRole("button", { name: "Open file" })).toHaveCount(0);
  const line = chat.getByRole("button", { name: /OrderSummary/ });
  await line.click();
  await expect(chat.getByRole("button", { name: "Open file" })).toHaveCount(1);
  expect(await line.locator("span").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});
