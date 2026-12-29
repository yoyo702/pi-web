import { test, expect } from "./support/test";
import { mockRunningSession } from "./support/mock-running-session";

test("inline thinking follows source order, loads deferred Markdown and keeps replies visible", async ({ page, isMobile }, info) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 700 });
  const requests: string[] = [];
  await page.route("**/entries/a/thinking?*", route => {
    requests.push(route.request().url());
    return route.fulfill({ json: { thinking: "Read **two files** before comparing." } });
  });
  await mockRunningSession(page, undefined, { busy: false, entryIds: ["u", "a", "r", "tip"], messages: [
    { role: "user", content: "Check project", timestamp: 1 },
    { role: "assistant", stopReason: "toolUse", timestamp: 2001, content: [
      { type: "text", text: "Working on it" }, { type: "thinking", thinking: "", deferred: true },
      { type: "toolCall", toolName: "read", input: { path: "README.md" }, toolCallId: "inspect" },
    ] },
    { role: "toolResult", toolName: "read", toolCallId: "inspect", isError: false, content: [{ type: "text", text: "Read result" }] },
    { role: "assistant", stopReason: "stop", timestamp: 4001, content: [{ type: "text", text: "Finished" }] },
  ] });
  expect(requests).toHaveLength(0);
  const button = page.getByRole("button", { name: "Conversation display", exact: true });
  const menu = page.getByRole("dialog", { name: "Conversation display" });
  const close = menu.getByRole("button", { name: "Close display settings" });
  await expect(button).toBeInViewport();
  await button.click();
  await menu.getByRole("button", { name: "Thinking", exact: true }).click();
  await expect(close).toBeInViewport();
  await page.screenshot({ path: info.outputPath("display-menu.png") });
  await close.click();
  const thought = page.locator(".thinking-text strong");
  await expect(thought).toHaveText("two files");
  expect(requests[0]).toContain("blockIndex=1");
  const mixed = page.locator('[data-entry-id="a"]');
  await expect(mixed).toContainText(/Working on it[\s\S]*two files[\s\S]*README/);
  await expect(page.getByText("Read result", { exact: true })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("inline.png") });
  await mixed.getByRole("button", { name: /^Thinking/ }).click();
  await expect(thought).toHaveCount(0);
  await page.reload();
  await expect(thought).toBeVisible();
  await button.click();
  await menu.getByRole("button", { name: "Detailed" }).click();
  await close.click();
  await expect(mixed).toContainText("Read result");
  await button.click();
  await menu.getByRole("checkbox", { name: /Collapse thinking/ }).check();
  await close.click();
  await expect(thought).toHaveCount(0);
  await button.click();
  await menu.getByRole("button", { name: "Use device default" }).click();
  await close.click();
  await expect(page.getByRole("button", { name: /Process details/ })).toBeVisible();
  await expect(page.getByText("Working on it", { exact: true })).toBeVisible();
  await expect(page.getByText("Finished", { exact: true })).toBeVisible();
});

test("switching modes while reading preserves the visible entry", async ({ page }) => {
  const messages = Array.from({ length: 40 }, (_, i) => i % 2 === 0
    ? { role: "user", content: "Question " + i, timestamp: i }
    : { role: "assistant", stopReason: "stop", timestamp: i, content: [
      { type: "thinking", thinking: "Review the source. ".repeat(14) },
      { type: "text", text: i === 39 ? "Working on it" : "Answer " + i },
    ] });
  await mockRunningSession(page, undefined, { busy: false, messages, entryIds: messages.map((_, i) => "id" + i) });
  const target = page.locator('[data-entry-id="id18"]');
  await target.evaluate(row => {
    const el = row.closest(".overflow-y-auto.pt-4")!;
    el.dispatchEvent(new Event("touchmove"));
    el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top + 4;
    el.dispatchEvent(new Event("scroll"));
  });
  const offset = () => target.evaluate(row => row.getBoundingClientRect().top - row.closest(".overflow-y-auto.pt-4")!.getBoundingClientRect().top);
  await expect.poll(offset).toBeCloseTo(-4, 0);
  await page.getByRole("button", { name: "Conversation display", exact: true }).click();
  const menu = page.getByRole("dialog", { name: "Conversation display" });
  await menu.getByRole("button", { name: "Thinking", exact: true }).click();
  await menu.getByRole("button", { name: "Close display settings" }).click();
  await expect(page.locator(".thinking-text").first()).toBeAttached();
  await expect.poll(async () => Math.abs(await offset() + 4)).toBeLessThan(3);
});

test("jump to prompts and saved messages, quote only one code block", async ({ page }) => {
  await mockRunningSession(page, undefined, { busy: false, entryIds: ["u1", "a1", "u2", "tip"], messages: [
    { role: "user", content: "First question", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "Working on it" }], timestamp: 2 },
    { role: "user", content: "Another question", timestamp: 3 },
    { role: "assistant", content: [{ type: "text", text: "Other prose\n\n```js\nconst x = 2;\n```" }], timestamp: 4 },
  ] });
  const dialog = page.getByRole("dialog");
  const message = page.locator('[data-entry-id="a1"]');
  await message.getByLabel("Quote message").click();
  await dialog.getByText("Save message on this device").click();
  await dialog.getByText("Next prompt").click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Add to chat", exact: true }).click();
  await dialog.getByText("Saved messages").click();
  await dialog.getByLabel("Locate original message").click();
  await expect(message).toBeInViewport();
  await page.getByLabel("Quote code", { exact: true }).click();
  await expect(dialog.getByRole("blockquote")).toContainText("const x = 2;");
  await expect(dialog.getByRole("blockquote")).not.toContainText("Other prose");
  await dialog.getByText("Previous prompt").click();
  await expect(dialog).toHaveCount(0);
});

test("outputs, agent handoff and independent split drafts", async ({ page, isMobile }, info) => {
  await mockRunningSession(page, undefined, { busy: false, entryIds: ["u1", "a1"], messages: [
    { role: "user", content: "Show results", timestamp: 1 },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Working on it\n\n[Report](./report.md) and [Demo](./demo.html)" }], timestamp: 2 },
  ] });
  const menu = page.getByRole("dialog");
  const pi = page.locator(".pi-chat textarea:visible").first();
  await pi.fill("Original draft");
  await page.getByRole("button", { name: "Add to chat", exact: true }).click();
  await menu.getByText("Conversation outputs").click();
  await expect(menu.locator(".chat-output")).toHaveCount(2);
  await menu.getByLabel("Filter outputs").fill("report");
  await expect(menu.locator(".chat-output")).toHaveCount(1);
  await menu.getByText("Source").click();
  await page.locator('[data-entry-id="a1"]').getByLabel("Quote message").click();
  await menu.getByText("Hand off to agent").click();
  await expect(menu.getByLabel("Handoff summary")).toHaveValue(/Working on it/);
  await menu.getByLabel("Remove demo.html").click();
  await menu.getByLabel("Handoff summary").fill("Verify this report");
  await page.screenshot({ path: info.outputPath("transfer.png") });
  await menu.getByText("Create handoff draft").click();
  const codex = page.locator(".codex-aui-thread .composer textarea:visible").first();
  await expect(codex).toHaveValue(/Verify this report[\s\S]*report.md/);
  await expect(codex).not.toHaveValue(/demo.html/);
  await page.getByRole("button", { name: "Return to handoff source" }).click();
  await expect(pi).toHaveValue("Original draft");
  if (isMobile) return;
  await page.getByLabel("Split chats").selectOption({ label: "New Codex chat" });
  await expect(codex).toBeVisible();
  await codex.fill("Other draft");
  await expect(pi).toHaveValue("Original draft");
  await pi.fill("Pi only");
  await expect(codex).toHaveValue("Other draft");
  await page.screenshot({ path: info.outputPath("split.png") });
  await page.reload();
  await expect(codex).toBeVisible();
  await expect(pi).toBeVisible();
  await pi.focus();
  await page.getByLabel("Split chats").selectOption("");
  await expect(codex).toBeHidden();
  await expect(pi).toHaveValue("Pi only");
});

test("chat templates preview parameters and append without sending", async ({ page }, info) => {
  await mockRunningSession(page, undefined, { busy: false });
  const input = page.locator(".pi-chat textarea:visible").first();
  await input.fill("Keep this");
  const menu = page.getByRole("dialog");
  const open = async () => {
    await page.getByRole("button", { name: "Add to chat", exact: true }).click();
    await menu.getByText("Chat templates").click();
  };
  await open();
  await menu.getByLabel("Template name").fill("Review files");
  await menu.getByLabel("Template text").fill("{{agent}} review {{file}} in {{project}}");
  await menu.getByText("Save template").click();
  await expect(menu.getByText("Add to draft")).toBeDisabled();
  await menu.getByLabel("Close", { exact: true }).click();
  await open();
  await menu.getByRole("button", { name: "Review files", exact: true }).click();
  await menu.getByLabel("file", { exact: true }).fill("demo.ts");
  await expect(menu.locator("pre")).toHaveText("Pi review demo.ts in pi-web-reliability");
  await page.screenshot({ path: info.outputPath("templates.png") });
  await menu.getByText("Add to draft").click();
  await expect(input).toHaveValue("Keep this\n\nPi review demo.ts in pi-web-reliability");
  await open();
  await menu.getByLabel("Delete template Review files").click();
  await expect(menu.getByRole("button", { name: "Review files", exact: true })).toHaveCount(0);
});

test("preview a document from the outputs list without opening other files", async ({ page,isMobile },info) => {
  const reads: string[] = [];
  await page.route("**/api/files/**", route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("type") === "read") reads.push(url.pathname);
    return route.fulfill({ json: { content: "# Generated report", language: "markdown", size: 18, mtimeMs: 10 } });
  });
  await mockRunningSession(page, undefined, { busy: false, entryIds: ["u", "tip"], messages: [
    { role: "user", content: "Show results", timestamp: 1 },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Working on it\n\n[Report](./report.md) and [Demo](./demo.html)" }], timestamp: 2 },
  ] });
  await page.getByRole("button", { name: "Add to chat", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Conversation outputs").click();
  await expect(dialog.getByRole("status")).toHaveText("Found 2 files in loaded replies");
  await dialog.screenshot({path:info.outputPath("list.png")});
  await dialog.getByLabel("Filter outputs").fill("missing");
  await expect(dialog.getByRole("status")).toHaveText("No matching files");
  await dialog.getByRole("button",{name:"Clear search"}).click();
  await dialog.getByLabel("Filter outputs").fill("report");
  await dialog.locator(".chat-output").filter({ hasText: "report.md" }).getByText("Preview").click();
  await expect(page.getByRole("heading", { name: "Generated report" })).toBeVisible();
  await expect(dialog.getByRole("region",{name:"File preview"})).toBeVisible();
  await expect(dialog.getByLabel("Filter outputs")).toBeVisible({visible:!isMobile});
  await dialog.screenshot({path:info.outputPath("output-preview.png")});
  await dialog.getByRole("button",{name:"Back to file list"}).click();
  await expect(dialog.getByLabel("Filter outputs")).toHaveValue("report");
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every(path => path.endsWith("report.md"))).toBe(true);
  await dialog.getByLabel("Filter outputs").fill("");
  await dialog.locator(".chat-output").filter({hasText:"demo.html"}).getByText("Preview").click();
  await expect(dialog.getByRole("region",{name:"File preview"})).toContainText("demo.html");
  await expect.poll(()=>reads.some(path=>path.endsWith("demo.html"))).toBeTruthy();
});

test("open an inline report directly in chat without fetching the other paths", async ({ page }) => {
  const reads: string[] = [];
  await page.route("**/api/files/**", route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("type") === "read") reads.push(url.pathname);
    return route.fulfill({ json: { content: "# Regression details", language: "markdown", size: 20, mtimeMs: 10 } });
  });
  await mockRunningSession(page, undefined, { busy: false, entryIds: ["u", "tip"], messages: [
    { role: "user", content: "Show results", timestamp: 1 },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Working on it\n\nSee `docs/release/environment.md`. Report: `reports/regression-123.md`." }], timestamp: 2 },
  ] });
  await expect(page.getByRole("link", { name: "docs/release/environment.md" })).toBeVisible();
  expect(reads).toHaveLength(0);
  await page.getByRole("link", { name: "reports/regression-123.md" }).click({ timeout: 5000 });
  await expect(page.getByRole("heading", { name: "Regression details" })).toBeVisible();
  expect([...new Set(reads)]).toEqual(["/api/files/tmp/pi-web-reliability/reports/regression-123.md"]);
});

test("inline report filename resolves in the workspace and ambiguous previews require a choice", async ({ page }) => {
  let searches = 0;
  await page.route("**/api/file-index?*", route => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has("basename")) return route.fallback();
    expect(params.get("cwd")).toBe("/tmp/pi-web-reliability");
    expect(params.get("basename")).toBe("DEPLOY.local.md");
    const matches = ["console/DEPLOY.local.md"];
    if (++searches === 1) matches.push("other/DEPLOY.local.md");
    return route.fulfill({ json: { matches, truncated: searches === 2 } });
  });
  const reads: string[] = [];
  await page.route("**/api/files/**", route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("type") === "read") reads.push(url.pathname);
    return route.fulfill({ json: { content: "# Console notes", language: "markdown", size: 15, mtimeMs: 10 } });
  });
  await mockRunningSession(page, undefined, { busy: false, entryIds: ["u", "tip"], messages: [
    { role: "user", content: "Show results", timestamp: 1 },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Working on it\n\n`DEPLOY.local.md` 已更新" }], timestamp: 2 },
  ] });
  expect(searches).toBe(0);
  await page.getByRole("link", { name: "DEPLOY.local.md" }).click();
  const picker = page.getByRole("dialog", { name: "DEPLOY.local.md" });
  await expect(picker.getByText("other/DEPLOY.local.md")).toBeVisible();
  expect(reads).toHaveLength(0);
  await picker.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Add to chat", exact: true }).click();
  await page.getByText("Conversation outputs").click();
  await page.locator(".chat-output").filter({ hasText: "DEPLOY.local.md" }).getByText("Preview").click();
  await expect(picker.getByText(/Search incomplete/)).toBeVisible();
  expect(reads).toHaveLength(0);
  await picker.getByRole("button", { name: "console/DEPLOY.local.md" }).click();
  await expect(page.getByRole("heading", { name: "Console notes" })).toBeVisible();
  expect([...new Set(reads)]).toEqual(["/api/files/tmp/pi-web-reliability/console/DEPLOY.local.md"]);
});

test("handoff resolves a bare filename on a legacy node and remembers the selected path", async ({ page }) => {
  let lookups = 0;
  await page.route("**/api/file-index?*", route => {
    if (!new URL(route.request().url()).searchParams.has("basename")) return route.fallback();
    lookups++;
    return route.fulfill({ json: { files: ["console/notes.md", "old-notes.md"], truncated: true } });
  });
  await mockRunningSession(page, undefined, { busy: false, entryIds: ["u1", "a1"], messages: [
    { role: "user", content: "Show results", timestamp: 1 },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Working on it\n\n`notes.md`" }], timestamp: 2 },
  ] });
  await page.locator('[data-entry-id="a1"]').getByLabel("Quote message").click();
  await page.getByText("Hand off to agent").click();
  await expect(page.getByText("Create handoff draft")).toBeDisabled();
  await page.getByText("Choose file · notes.md").click();
  const picker = page.getByRole("dialog", { name: "notes.md" });
  await expect(picker.getByText(/Limited file index/)).toBeVisible();
  await picker.getByRole("button", { name: "console/notes.md" }).click();
  await expect(page.locator(".chat-preview")).toContainText("Files in scope\n- console/notes.md");
  await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  await page.locator('[data-entry-id="a1"]').getByLabel("Quote message").click();
  await page.getByText("Hand off to agent").click();
  await expect(page.getByLabel("Remove console/notes.md")).toBeVisible();
  await page.getByText("Create handoff draft").click();
  await expect(page.locator(".codex-aui-thread .composer textarea:visible").first()).toHaveValue(/Files in scope\n- console\/notes\.md/);
  expect(lookups).toBe(1);
});

test("outputs show feedback from the workspace menu and the composer",async({page,isMobile},info)=>{
  await mockRunningSession(page,undefined,{busy:false});
  const showPanel=page.getByRole("button",{name:"Show file panel",exact:true}).first();
  if(await showPanel.isVisible())await showPanel.click();
  await page.getByRole("button",{name:"Open workspace tool",exact:true}).first().click({timeout:6000});
  await page.getByRole("menuitem",{name:"Conversation outputs"}).click({timeout:5000});
  const dialog=page.getByRole("dialog",{name:"Conversation outputs"});
  await expect(dialog.getByRole("status")).toHaveText("No files in loaded replies");
  await dialog.screenshot({path:info.outputPath("empty.png")});
  await dialog.getByRole("button",{name:"Close",exact:true}).click();
  if(isMobile)await page.getByRole("button",{name:/Back to workspace/}).first().click({timeout:4000});
  await page.getByRole("button",{name:"Add to chat",exact:true}).click();
  await page.getByText("Conversation outputs",{exact:true}).click();
  await expect(dialog.getByRole("status")).toHaveText("No files in loaded replies");
});
