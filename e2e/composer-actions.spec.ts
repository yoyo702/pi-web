import { expect, test } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";

test("composer tools keep the draft, pick files, and never send on selection", async ({ page, isMobile }, info) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 640 });
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await page.route("**/api/file-index?*", route => route.fulfill({ json: { files: ["src/My file.ts"] } }));
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  const add = page.getByRole("button", { name: "Add to chat", exact: true });
  const modal = page.getByRole("dialog");
  const input = page.getByRole("textbox").last();
  await input.fill("Check");
  await add.click();
  await expect(modal.getByRole("button", { name: "Ask in side chat" })).toBeInViewport();
  await expect(modal.locator(".composer-actions-media")).toHaveCSS("display", "grid");
  await expect.poll(() => modal.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return Math.abs(innerWidth <= 640
      ? rect.bottom - innerHeight
      : rect.top + rect.height / 2 - innerHeight / 2);
  })).toBeLessThan(2);
  await page.screenshot({ path: info.outputPath("actions.png") });
  await modal.getByText("Reference project file").click();
  await modal.getByText("src/My file.ts").click();
  await expect(input).toHaveValue('Check @"src/My file.ts" ');
  await add.click();
  await modal.getByText("Slash commands").click();
  await modal.getByRole("button", { name: /^\/compact/ }).first().click();
  await expect(input).toHaveValue('/compact Check @"src/My file.ts" ');
  for (const action of ["Choose files", "Take photo", "Photos"]) {
    await add.click();
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), modal.getByText(action).click()]);
    expect(await chooser.element().getAttribute("capture")).toBe(action === "Take photo" ? "environment" : null);
    expect(chooser.isMultiple()).toBe(action !== "Take photo");
    await chooser.setFiles(action === "Choose files"
      ? { name: "test.txt", mimeType: "text/plain", buffer: Buffer.from("Local text") }
      : { name: "pixel.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFNkAAAAASUVORK5CYII=", "base64") });
    await expect(modal).toHaveCount(0);
    await expect(input).toHaveValue(/Local text/);
  }
  await add.click();
  await modal.getByText("Sent history").click();
  await expect(page.getByRole("listbox", { name: "Input history" })).toBeVisible();
  await page.keyboard.press("Escape");
  await add.click();
  await modal.getByText("Ask in side chat").click();
  await modal.getByRole("textbox").fill("Why?");
  await modal.getByRole("button", { name: "Close" }).click();
  await expect(input).toHaveValue(/Local text/);
  expect(agentPosts.some(post => post.type === "prompt" || post.type === "fork_current")).toBe(false);
});

for (const busy of [false, true]) {
  test("BTW answers in place without touching the Pi conversation · " + (busy ? "busy" : "idle"), async ({ page }) => {
    await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
    const { agentPosts } = await mockRunningSession(page, undefined, { busy });
    const requests: unknown[] = [];
    await page.route("**/api/btw", route => {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ json: { text: "A separate answer" } });
    });
    const input = page.getByRole("textbox").last();
    await input.fill("Keep this on the main thread");
    const url = page.url();
    await page.getByRole("button", { name: "Add to chat" }).click();
    await page.getByText("Ask in side chat").click();
    await page.getByLabel("Side question").fill("What does this mean?");
    await page.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(page.getByRole("region", { name: "Side answer" })).toContainText("A separate answer");
    expect(requests).toEqual([{ cwd: session.cwd, question: "What does this mean?" }]);
    await page.getByRole("dialog").getByLabel("Close").click();
    await expect(input).toHaveValue("Keep this on the main thread");
    await expect(page).toHaveURL(url);
    await expect(page.getByText("A separate answer")).toHaveCount(0);
    expect(agentPosts.some(p => ["prompt", "steer", "follow_up", "fork", "fork_current", "abort"].includes(String(p.type)))).toBe(false);
  });
}

test("/btw bypasses steering and follow-up during an active turn", async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: true });
  await page.route("**/api/btw", route => route.fulfill({ json: { text: "Independent answer" } }));
  const input = page.getByRole("textbox").last();
  await input.fill("/btw Question outside the turn");
  await input.press("Enter");
  await expect(page.getByRole("dialog")).toContainText("Question outside the turn");
  await expect(page.getByRole("region", { name: "Side answer" })).toContainText("Independent answer");
  expect(agentPosts.some(p => ["prompt", "steer", "follow_up", "fork", "fork_current", "abort"].includes(String(p.type)))).toBe(false);
});

test("a PDF requires explicit upload confirmation and never overwrites a project file", async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await mockRunningSession(page, undefined, { busy: false });
  const uploads: string[] = [];
  await page.route("**/api/files/**", route => {
    uploads.push(route.request().url());
    return route.fulfill({ json: { uploaded: ["My doc.pdf"] } });
  });
  await page.getByRole("button", { name: "Add to chat" }).click();
  const [picker] = await Promise.all([page.waitForEvent("filechooser"), page.getByText("Choose files").click()]);
  await picker.setFiles({ name: "My doc.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF") });
  const confirm = page.getByRole("button", { name: "Upload and reference" });
  await expect(confirm).toBeVisible();
  expect(uploads).toHaveLength(0);
  await confirm.click();
  await expect(page.getByRole("textbox").last()).toHaveValue('@"My doc.pdf" ');
  expect(uploads).toHaveLength(1);
  expect(new URL(uploads[0]).searchParams.get("conflict")).toBe("error");
});

test("workspace history works with no visible prompts and side questions can open while busy", async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await page.route("**/api/message-search?sent=1&*", route => route.fulfill({ json: { messages: ["Earlier workspace prompt"] } }));
  const { agentPosts } = await mockRunningSession(page, undefined, {
    busy: true,
    messages: [{ role: "assistant", content: [{ type: "text", text: "Working on it" }], timestamp: 2 }],
    entryIds: ["tip"],
  });
  const add = page.getByRole("button", { name: "Add to chat" });
  await add.click();
  await page.getByText("Sent history").click();
  await page.getByRole("option", { name: "Earlier workspace prompt" }).click();
  await expect(page.getByRole("textbox").last()).toHaveValue("Earlier workspace prompt");
  await add.click();
  await page.getByText("Ask in side chat").click();
  await page.getByLabel("Side question").fill("Follow this up");
  await expect(page.getByRole("button", { name: "Ask", exact: true })).toBeEnabled();
  expect(agentPosts.some(post => post.type === "prompt" || post.type === "fork_current")).toBe(false);
});

test("side draft survives reload and a failed BTW request without replacing the main draft", async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await mockRunningSession(page, undefined, { busy: false });
  await page.route("**/api/btw", route => route.fulfill({ status: 502, json: { error: "Model unavailable" } }));
  const input = page.getByRole("textbox").last();
  await input.fill("main draft");
  const side = async () => {
    await page.getByRole("button", { name: "Add to chat" }).click();
    await page.getByText("Ask in side chat").click();
  };
  await side();
  await page.getByLabel("Side question").fill("separate draft");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("Model unavailable");
  await page.getByRole("dialog").getByLabel("Close").click();
  await expect(input).toHaveValue("main draft");
  await page.reload();
  await expect(input).toHaveValue("main draft");
  await side();
  await expect(page.getByLabel("Side question")).toHaveValue("separate draft");
});

test("legacy node fetches original Codex prompts only on request", async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await page.route("**/api/home?capabilities=1", route => route.fulfill({ json: { home: "/tmp" } }));
  await page.route("**/api/codex/sessions?*", route => route.fulfill({ json: { sessions: [{ id: "old-code", cwd: session.cwd }] } }));
  await page.route("**/api/codex/sessions/old-code?*", route => route.fulfill({ json: { recentMessages: [{ role: "user", text: "preview only" }] } }));
  let reads = 0;
  const text = "line one\n    " + "x".repeat(800);
  await page.route("**/api/codex/chat/old-code", route => {
    reads++;
    return route.fulfill({ json: { thread: { thread: { cwd: session.cwd, turns: [{ items: [{ type: "userMessage", content: [{ type: "text", text }] }] }] } } } });
  });
  await mockRunningSession(page, undefined, { busy: false });
  await page.getByRole("button", { name: "Add to chat" }).click();
  await page.getByText("Sent history").click();
  const preview = page.getByRole("option", { name: /preview only/ });
  await expect(preview).toBeVisible();
  expect(reads).toBe(0);
  await preview.click();
  await page.getByRole("option", { name: /line one/ }).click();
  await expect(page.getByRole("textbox").last()).toHaveValue(text);
  expect(reads).toBe(1);
});

test("history retry distinguishes unavailable, partial and empty results", async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  let reads = 0;
  await page.route("**/api/message-search?sent=1&*", route => {
    reads++;
    return route.fulfill(reads === 1 ? { status: 503, json: {} } : { json: { messages: reads === 2 ? ["Recovered"] : [], partial: reads === 2 } });
  });
  await mockRunningSession(page, undefined, { busy: false, messages: [
    { role: "assistant", content: [{ type: "text", text: "Working on it" }], timestamp: 2 },
  ], entryIds: ["tip"] });
  await page.getByRole("button", { name: "Add to chat" }).click();
  await page.getByText("Sent history").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Could not load workspace history.")).toBeVisible();
  await dialog.getByText("Retry").click();
  await expect(dialog.getByText("Recovered")).toBeVisible();
  await expect(dialog.getByText("Some conversations could not be read.")).toBeVisible();
  await dialog.getByText("Retry").click();
  await expect(dialog.getByText("No sent messages in this workspace yet.")).toBeVisible();
});

test("BTW explains a legacy node before submitting and keeps the question", async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await page.route("**/api/home?capabilities=1", route => route.fulfill({ json: { home: "/tmp" } }));
  let sent = false;
  await page.route("**/api/btw", route => { sent = true; return route.abort(); });
  await mockRunningSession(page, undefined, { busy: true });
  const open = async () => {
    await page.getByRole("button", { name: "Add to chat" }).click();
    await page.getByText("Ask in side chat").click();
  };
  await open();
  await expect(page.getByText(/needs an update to support/)).toBeVisible();
  await page.getByLabel("Side question").fill("Keep me");
  await expect(page.getByRole("button", { name: "Ask", exact: true })).toBeDisabled();
  await page.getByRole("dialog").getByLabel("Close").click();
  await open();
  await expect(page.getByLabel("Side question")).toHaveValue("Keep me");
  expect(sent).toBe(false);
});

test("BTW minimizes mid-request, keeps follow-ups isolated and clears context on close", async ({ page }, info) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: true });
  const requests: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/btw", async route => {
    requests.push(route.request().postDataJSON());
    await gate;
    await route.fulfill({ json: { text: "Answer " + requests.length } });
  });
  const input = page.getByPlaceholder("Add to this turn, or queue for the next…");
  const side = page.getByLabel("Side question");
  const open = async () => {
    await page.getByRole("button", { name: "Add to chat" }).click();
    await page.getByText("Ask in side chat").click();
  };
  const ask = async (value: string) => {
    await side.fill(value);
    await page.getByRole("button", { name: "Ask", exact: true }).click();
  };
  await open();
  await ask("First");
  await expect.poll(() => requests.length).toBe(1);
  await page.getByLabel("Minimize side chat").click();
  await input.fill("Private main draft");
  release();
  await page.getByRole("button", { name: "Restore side chat" }).click();
  await expect(page.getByRole("region", { name: "Side answer" })).toContainText("Answer 1");
  await ask("Second");
  await expect(page.getByRole("region", { name: "Side answer" })).toContainText("Answer 2");
  expect(requests[1]).toEqual({ cwd: session.cwd, question: "Second", history: [{ question: "First", answer: "Answer 1" }] });
  await page.screenshot({ path: info.outputPath("side-turns.png") });
  await page.getByRole("dialog").getByLabel("Close").click();
  await expect(input).toHaveValue("Private main draft");
  await open();
  await page.getByText(/Side chat history/).click();
  await page.locator(".btw-history summary").filter({ hasText: "First" }).click();
  await expect(page.locator(".btw-history")).toContainText("Answer 1");
  await ask("Third");
  await expect(page.getByRole("region", { name: "Side answer" })).toContainText("Answer 3");
  expect(requests[2]).toEqual({ cwd: session.cwd, question: "Third" });
  await page.getByRole("dialog").getByLabel("Close").click();
  await open();
  await page.getByText(/Side chat history/).click();
  for (const answer of ["Answer 1", "Answer 2", "Answer 3"]) {
    await expect(page.locator(".btw-history")).toContainText(answer);
  }
  await page.getByRole("button", { name: "Clear history" }).click();
  await expect(page.locator(".btw-history")).toHaveCount(0);
  expect(agentPosts.some(post => ["prompt", "steer", "follow_up"].includes(String(post.type)))).toBe(false);
});

test("BTW long press previews a quote without sending or replacing a draft", async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  const input = page.getByPlaceholder("Message… Type / for commands, @ for files");
  await input.fill("Original draft");
  let sent = false;
  await page.route("**/api/btw", route => { sent = true; return route.abort(); });
  const text = page.getByText("Working on it", { exact: true }).first();
  await text.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, clientX: 60, clientY: 40 });
  await text.dispatchEvent("pointermove", { pointerType: "touch", isPrimary: true, clientX: 60, clientY: 90 });
  await page.waitForTimeout(500);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await text.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, clientX: 60, clientY: 40 });
  await expect(page.getByRole("dialog", { name: "Quote message" })).toBeVisible();
  await page.getByText("Ask in side chat").click();
  await expect(page.getByLabel("Side question")).toHaveValue("> Working on it\n\n");
  await page.getByRole("dialog").getByLabel("Close").click();
  await expect(input).toHaveValue("Original draft");
  await page.getByRole("button", { name: "Quote message" }).last().click();
  await page.getByText("Quote in main chat").click();
  await expect(input).toHaveValue("> Working on it\n\nOriginal draft");
  expect(sent).toBe(false);
  expect(agentPosts.some(post => post.type === "prompt")).toBe(false);
});

test("BTW streams before completion, cancels cleanly and quotes into the existing draft", async ({ page }, info) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1");
    const original = window.fetch.bind(window);
    const requests: unknown[] = [];
    window.fetch = async (url, options) => {
      if (url !== "/api/btw") return original(url, options);
      requests.push(JSON.parse(String(options?.body)));
      const stream = new ReadableStream({
        start(controller) {
          const emit = (event: object) => controller.enqueue(new TextEncoder().encode(JSON.stringify(event) + "\n"));
          options?.signal?.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")));
          emit({ delta: requests.length === 1 ? "Incomplete text" : "New text" });
          Object.assign(window, { sideRequests: requests, finishAnswer: () => {
            emit({ text: "New text\nSecond line" });
            controller.close();
          } });
        },
      });
      return new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } });
    };
  });
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  const input = page.getByPlaceholder("Message… Type / for commands, @ for files");
  await input.fill("Keep this draft");
  const add = page.getByRole("button", { name: "Add to chat" });
  await add.click();
  const [picker] = await Promise.all([page.waitForEvent("filechooser"), page.getByText("Photos", { exact: true }).click()]);
  await picker.setFiles({ name: "pixel.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFNkAAAAASUVORK5CYII=", "base64") });
  const image = page.locator('img[src^="blob:"], img[src^="data:image"]').first();
  await expect(image).toBeVisible();
  await add.click();
  await page.getByText("Ask in side chat").click();
  const side = page.getByLabel("Side question");
  const ask = page.getByRole("button", { name: "Ask", exact: true });
  const quote = page.getByRole("button", { name: "Quote in main draft" });
  await side.fill("Short answer");
  await ask.click();
  await expect(page.getByRole("region", { name: "Side answer" })).toContainText("Incomplete text");
  await page.getByText("Cancel request").click();
  await expect(page.getByText(/excluded from follow-ups/)).toBeVisible();
  await expect(quote).toHaveCount(0);
  await expect(side).toHaveValue("Short answer");
  await ask.click();
  await expect(page.getByRole("region", { name: "Side answer" })).toContainText("New text");
  await page.getByLabel("Minimize side chat").click();
  await page.evaluate(() => (window as unknown as { finishAnswer(): void }).finishAnswer());
  await page.getByLabel("Restore side chat").click();
  await expect(page.getByRole("region", { name: "Side answer" })).toContainText("Second line");
  await page.screenshot({ path: info.outputPath("quote-answer.png") });
  await quote.click();
  await expect(input).toHaveValue("> New text\n> Second line\n\nKeep this draft");
  await expect(image).toBeVisible();
  await expect(page.getByLabel("Restore side chat")).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { sideRequests: unknown[] }).sideRequests))
    .toEqual(Array(2).fill({ cwd: session.cwd, question: "Short answer" }));
  expect(agentPosts.some(post => post.type === "prompt")).toBe(false);
});

test("BTW reviews project text, sends an image once and keeps the selected model local", async ({ page }, info) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await page.route("**/api/home?capabilities=1", route => route.fulfill({ json: { capabilities: { btw: true, btwOptions: true } } }));
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  await page.route("**/api/models?*", route => route.fulfill({ json: { modelList: [{ provider: "sample", id: "vision" }] } }));
  await page.route("**/api/file-index?*", route => route.fulfill({ json: { files: ["src/test.ts"] } }));
  await page.route("**/api/files/**", route => route.fulfill({ json: { editable: true, content: "const value = 1;" } }));
  const requests: unknown[] = [];
  await page.route("**/api/btw", route => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: { text: "OK" } });
  });
  await page.getByRole("button", { name: "Add to chat" }).click();
  await page.getByText("Ask in side chat").click();
  const side = page.getByLabel("Side question");
  await side.fill("Explain");
  await page.getByLabel("Side model").selectOption({ label: "sample / vision" });
  await page.getByLabel("Insert project text").click();
  await page.getByText("src/test.ts").click();
  await expect(side).toHaveValue(/> const value = 1;/);
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#2563eb";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "white";
    context.fillRect(120, 45, 60, 60);
    return canvas.toDataURL().split(",")[1];
  });
  const picker = page.waitForEvent("filechooser");
  await page.getByLabel("Attach side image").click();
  await (await picker).setFiles({ name: "a.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
  await expect(page.getByLabel("Remove image 1")).toBeVisible();
  expect(requests).toHaveLength(0);
  const ask = page.getByRole("button", { name: "Ask", exact: true });
  await expect(ask).toBeInViewport();
  await page.screenshot({ path: info.outputPath("side-options.png") });
  await ask.click();
  await expect(side).toHaveValue("");
  expect(requests[0]).toMatchObject({ model: { provider: "sample", id: "vision" }, images: [{ data: png, mimeType: "image/png" }] });
  await side.fill("More");
  await ask.click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1]).not.toHaveProperty("images");
  expect(agentPosts.filter(post => post.type !== "get_tools")).toEqual([]);
});

test("composer tools save, search, quote and remove a message without sending", async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  await page.getByRole("button", { name: "Quote message" }).last().click();
  await page.getByText("Save message on this device").click();
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find(k => k.includes("saved-messages:v1"))!;
    const [row] = JSON.parse(localStorage.getItem(key)!);
    localStorage.setItem(key, JSON.stringify([row, { ...row, conversation: "other" }, "Legacy quote"]));
  });
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Back").click();
  await dialog.getByText("Saved messages").click();
  await expect(dialog.getByText("Legacy quote")).toBeVisible();
  await dialog.getByLabel("Search saved messages").fill("working");
  await expect(dialog.getByText("Working on it")).toHaveCount(2);
  await dialog.getByRole("button", { name: "Remove saved message" }).last().click();
  await expect(dialog.getByRole("button", { name: "Locate original message" })).toBeVisible();
  await dialog.getByText("Working on it").click();
  await dialog.getByText("Remove saved message").click();
  await expect(dialog.getByText("Save message on this device")).toBeVisible();
  await dialog.getByText("Quote in main chat").click();
  expect(agentPosts.filter(post => post.type !== "get_tools")).toEqual([]);
});

test("control hints explain icons without activating a long press", async ({ page, isMobile, browserName }, info) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  if (isMobile) await page.setViewportSize({ width: 320, height: 640 });
  await mockRunningSession(page, undefined, { busy: false });
  const add = page.getByRole("button", { name: "Add to chat", exact: true });
  const hint = page.locator(".control-hint");
  if (!isMobile) {
    await add.hover();
    await expect(hint).toContainText("Attach files");
    await page.mouse.move(2, 2);
    await expect(hint).toHaveCount(0);
    await add.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(hint).toContainText("Add to chat");
    await page.keyboard.press("Escape");
    await expect(hint).toHaveCount(0);
  } else {
    const files = page.getByRole("navigation", { name: "Mobile navigation" }).getByLabel("Files");
    if (browserName === "chromium") {
      const cdp = await page.context().newCDPSession(page);
      const box = (await files.boundingBox())!;
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 10, y: box.y + 10 }] });
      await expect(hint).toContainText("Browse project files");
      await page.screenshot({ path: info.outputPath("files-hint.png") });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
      await expect(files).toHaveAttribute("aria-pressed", "false");
    }
    const touch = { pointerId: 7, pointerType: "touch", isPrimary: true, clientX: 10, clientY: 30, button: 0 };
    await add.dispatchEvent("pointerdown", touch);
    await add.dispatchEvent("pointermove", { ...touch, clientY: 60 });
    await page.waitForTimeout(530);
    await expect(hint).toHaveCount(0);
    await add.dispatchEvent("pointerdown", touch);
    await expect(hint).toContainText("Attach files");
    await add.dispatchEvent("pointerup", touch);
    await add.dispatchEvent("click");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
  await add.click();
  await page.getByText("Ask in side chat").click();
  const close = page.getByRole("dialog").getByLabel("Close", { exact: true });
  await close.dispatchEvent("pointerdown", { pointerId: 9, pointerType: "touch", isPrimary: true, button: 0 });
  await expect(hint).toHaveText("Close");
  await expect(hint).toBeInViewport();
  await close.dispatchEvent("pointerup", { pointerId: 9, pointerType: "touch", isPrimary: true });
  await close.dispatchEvent("click");
  await expect(page.getByRole("dialog")).toBeVisible();
  await close.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("conversation outline, stashed text and tool-use prose stay independent of sends", async ({ page }, info) => {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await page.route("**/entries/call/thinking?blockIndex=1", route => route.fulfill({ json: { thinking: "Recorded step" } }));
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false, messages: [
    { role: "user", content: "Review the checklist" },
    { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Only 2 of 23 items have passed." },
      { type: "thinking", thinking: "", deferred: true },
      { type: "toolCall", toolName: "read", toolCallId: "check", input: { path: "check.md" } }] },
    { role: "toolResult", toolCallId: "check", toolName: "read", content: [{ type: "text", text: "ok" }] },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Working on it" }] },
  ], entryIds: ["user", "call", "result", "tip"] });
  await expect(page.getByText("Only 2 of 23 items have passed.")).toBeVisible();
  await expect(page.getByRole("button", { name: /Read 1 file/ })).toHaveAttribute("aria-expanded", "false");
  const input = page.locator(".composer-row textarea");
  const add = page.getByRole("button", { name: "Add to chat", exact: true });
  const modal = page.getByRole("dialog");
  await input.fill("Draft one");
  await add.click();
  await modal.getByText("Stashed drafts").click();
  await modal.getByText("Stash current text").click();
  await expect(input).toHaveValue("");
  await input.fill("Current");
  await add.click();
  await modal.getByText("Stashed drafts").click();
  await modal.getByText("Draft one").click();
  await expect(input).toHaveValue("Current\nDraft one");
  await add.click();
  const grid = modal.locator(".chat-tool-grid");
  const metrics = await grid.evaluate(el => ({
    overflow: el.scrollWidth - el.clientWidth,
    heights: Array.from(el.querySelectorAll("button"), button => button.getBoundingClientRect().height),
    hints: Array.from(el.querySelectorAll("small"), hint => hint.getBoundingClientRect().top),
  }));
  expect(metrics.overflow).toBeLessThanOrEqual(1);
  expect(Math.min(...metrics.heights)).toBeGreaterThanOrEqual(48);
  expect(Math.abs(metrics.hints[0] - metrics.hints[1])).toBeLessThan(1);
  await modal.screenshot({ path: info.outputPath("menu.png"), scale: "css" });
  await modal.getByText("Conversation outline").click();
  await modal.screenshot({ path: info.outputPath("outline.png"), scale: "css" });
  await modal.getByRole("searchbox").fill("check");
  await modal.getByText("Review the checklist").click();
  await expect(page.locator("[data-outline-target]")).toContainText("Review the checklist");
  await expect(page.getByRole("status").filter({ hasText: "Jumped to prompt 1 of 1" })).toBeVisible();
  await expect(input).toHaveValue("Current\nDraft one");
  await expect(page.locator(".message.is-user")).toBeInViewport();
  await page.screenshot({ path: info.outputPath("readable.png") });
  await page.getByRole("button", { name: /Read 1 file/ }).click();
  await page.getByRole("button", { name: "Thinking", exact: true }).click();
  await expect(page.getByText("Recorded step")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: /Read 1 file/ })).toHaveAttribute("aria-expanded", "true");
  expect(agentPosts.some(post => post.type === "prompt")).toBe(false);
});

test("page feedback captures a selection and groups comments without sending", async ({page}, info)=>{
  const {agentPosts}=await mockRunningSession(page,undefined,{busy:false});
  const input=page.locator(".pi-chat textarea:visible").first();
  await input.fill("Keep draft");
  await page.getByRole("button",{name:"Add to chat",exact:true}).click();
  await page.getByRole("button",{name:"Page feedback"}).click();
  const picker=page.locator(".feedback-picker");
  await picker.click({position:{x:80,y:50}});
  const sheet=page.getByRole("dialog",{name:"Page feedback"});
  await expect(sheet.locator("canvas")).toBeVisible({timeout:20000});
  await sheet.getByLabel("Feedback 1").fill("Align label");
  await sheet.getByText("Select another").click();
  await page.getByLabel("Screenshot",{exact:true}).uncheck();
  await page.mouse.move(40,100);await page.mouse.down();await page.mouse.move(155,180);await page.mouse.up();
  await sheet.getByLabel("Feedback 2").fill("Adjust spacing");
  await sheet.screenshot({path:info.outputPath("feedback.png")});
  await sheet.getByText("Add to draft").click();
  await expect(input).toHaveValue(/Keep draft[\s\S]*Page Feedback[\s\S]*Align label[\s\S]*115×80[\s\S]*Adjust spacing/);
  expect(agentPosts.filter(p=>p.type==="prompt")).toHaveLength(0);
});

for (const engine of ["pi","codex","claude"]) test("worktree creation opens a separate "+engine+" draft and keeps the source session", async ({page,isMobile})=>{
  test.skip(isMobile,"Desktop sidebar workflow");
  const path=session.cwd+"-worktrees/review";
  let created=false;
  await page.route("**/api/worktrees**",route=>{
    const req=route.request();
    if(req.method()==="POST"){
      expect(req.postDataJSON()).toEqual({cwd:session.cwd,branch:"review"});
      created=true;
      return route.fulfill({json:{path,branch:"review"}});
    }
    return route.fulfill({json:{projectRoot:session.cwd,isGit:true,isTopLevel:true,worktrees:[
      {path:session.cwd,branch:"main",isMain:true},...(created?[{path,branch:"review",isMain:false}]:[]),
    ]}});
  });
  const {agentPosts}=await mockRunningSession(page,undefined,{busy:false});
  await page.getByTitle("Switch worktree: "+session.cwd,{exact:true}).click({timeout:8000});
  await page.getByText("New worktree…",{exact:true}).click();
  await page.getByPlaceholder("branch name").fill("review");
  await page.getByLabel("Open after creation").selectOption(engine);
  await page.getByRole("button",{name:"Create",exact:true}).click();
  await expect(page.getByTitle("Switch worktree: "+path,{exact:true})).toBeVisible();
  if(engine==="pi") await expect(page).not.toHaveURL(/session=reliability-session/);
  else await expect(page.locator("section").filter({hasText:engine==="codex"?"Codex Chat · New chat":"Claude Chat · New chat"}).first()).toBeVisible();
  expect(agentPosts.some(p=>p.type==="prompt")).toBe(false);
});

test("quick replies and dictation insert editable text without sending",async({page})=>{
  await page.addInitScript(()=>{
    class Speech {
      onresult?: (event:unknown)=>void;
      onend?:()=>void;
      start(){this.onresult?.({results:[[{transcript:"示例"}]]});this.onend?.();}
      abort(){}
    }
    Object.defineProperty(window,"SpeechRecognition",{value:Speech,configurable:true});
  });
  const {agentPosts}=await mockRunningSession(page,undefined,{busy:false});
  await page.getByRole("button", { name: "Dictate message" }).click();
  await page.getByRole("button",{name:"继续",exact:true}).click();
  await expect(page.getByLabel("Reply draft")).toHaveValue("示例\n继续");
  const modal = page.getByRole("dialog");
  await modal.getByRole("button", { name: "Remove last dictation" }).click();
  await expect(modal.getByLabel("Reply draft")).toHaveValue("继续");
  await modal.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(modal.getByLabel("Reply draft")).toHaveValue("示例\n继续");
  await page.getByText("Insert into draft").click();
  await expect(page.getByRole("textbox").last()).toHaveValue(/示例\n继续/);
  expect(agentPosts.some(p=>["prompt","steer","follow_up"].includes(String(p.type)))).toBe(false);
});

test("dictation explains browser failures and preserves the draft for retry", async ({ page }, info) => {
  await page.addInitScript(() => {
    const failures = ["not-allowed", "network", "audio-capture", "no-speech"];
    class Speech {
      onerror?: (event: { error: string }) => void;
      onstart?: () => void;
      onend?: () => void;
      start() {
        this.onstart?.();
        const error = failures.shift();
        if (error) this.onerror?.({ error });
      }
      stop() { this.onend?.(); }
      abort() {}
    }
    Object.defineProperty(window, "SpeechRecognition", { value: Speech, configurable: true });
  });
  await mockRunningSession(page, undefined, { busy: false });
  await page.getByRole("button", { name: "Dictate message" }).click();
  const modal = page.getByRole("dialog");
  await modal.getByLabel("Reply draft").fill("Keep my text");
  await expect(modal.getByRole("alert")).toContainText("Dictation blocked");
  for (const message of ["speech service", "Cannot capture audio", "No speech detected"]) {
    await modal.getByText("Start dictation").click();
    await expect(modal.getByRole("alert")).toContainText(message);
    await expect(modal.getByLabel("Reply draft")).toHaveValue("Keep my text");
  }
  await modal.screenshot({ path: info.outputPath("voice.png"), scale: "css" });
  await modal.getByText("Start dictation").click();
  await expect(modal.getByRole("status")).toContainText("Listening");
  await modal.getByRole("button", { name: "Remove last dictation" }).click({delay:750});
  await expect(modal.getByLabel("Reply draft")).toHaveValue("");
  await modal.getByText("Start dictation").click();
  await modal.getByText("Stop listening").click();
  await expect(modal.getByRole("alert")).toContainText("No speech detected");
});

test("missing browser dictation still permits keyboard input", async ({ page }) => {
  await page.addInitScript(() => {
    for (const key of ["SpeechRecognition", "webkitSpeechRecognition"])
      Object.defineProperty(window, key, { value: undefined, configurable: true });
  });
  await mockRunningSession(page, undefined, { busy: false });
  await page.getByRole("button", { name: "Dictate message" }).click();
  const modal = page.getByRole("dialog");
  await expect(modal.getByRole("status")).toContainText("does not offer speech recognition");
  await modal.getByLabel("Reply draft").fill("Keyboard");
  await modal.getByText("Insert into draft").click();
  await expect(page.getByRole("textbox").last()).toHaveValue("Keyboard");
});

test("direct dictation removes one segment per tap and restores a held clear", async ({ page }, info) => {
  await page.addInitScript(() => {
    let n = 0;
    class Speech {
      onresult?: (event: unknown) => void;
      onend?: () => void;
      start() {
        this.onresult?.({ results: [[{ transcript: "语音" + ++n }]] });
        this.onend?.();
      }
      abort() {}
    }
    Object.defineProperty(window, "SpeechRecognition", { value: Speech, configurable: true });
  });
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false });
  const main = page.getByRole("textbox").last();
  await main.fill("Main draft");
  const mic = page.getByRole("button", { name: "Dictate message", exact: true });
  await expect(mic).toBeInViewport();
  await mic.click();
  const modal = page.getByRole("dialog");
  const draft = modal.getByLabel("Reply draft");
  const erase = modal.getByRole("button", { name: "Remove last dictation" });
  await expect(draft).toHaveValue("语音1");
  await modal.getByText("Start dictation").click();
  await modal.getByText("继续", { exact: true }).click();
  await modal.getByText("Start dictation").click();
  await draft.fill("手动\n语音1\n语音2\n继续\n语音3");
  await erase.click();
  await expect(draft).toHaveValue("手动\n语音1\n语音2\n继续");
  await erase.click();
  await expect(draft).toHaveValue("手动\n语音1\n继续");
  await modal.screenshot({path:info.outputPath("segments.png"),scale:"css"});
  await erase.click({ delay: 750 });
  await expect(draft).toHaveValue("");
  await expect(modal.getByText("Insert into draft")).toBeDisabled();
  await modal.getByText("Undo", {exact:true}).click();
  await expect(draft).toHaveValue("手动\n语音1\n继续");
  await erase.click();
  await expect(draft).toHaveValue("手动\n继续");
  await erase.click();
  await expect(draft).toHaveValue("手动\n继续");
  await modal.getByRole("button", {name:"Close",exact:true}).click();
  await expect(main).toHaveValue("Main draft");
  expect(agentPosts.some(p=>["prompt","steer","follow_up"].includes(String(p.type)))).toBe(false);
});

test("Pi portrait model stays readable during a turn", async ({page, isMobile}, info) => {
  test.skip(!isMobile, "portrait");
  await mockRunningSession(page, undefined, {busy:true});
  const toolbar = page.locator(".composer-toolbar:visible").first();
  for (const width of [412, 390, 360, 320]) {
    await page.setViewportSize({width, height:740});
    const label = toolbar.locator(".composer-model > span > span");
    await expect(label).toHaveText("gpt-5.6-sol");
    await expect(label).toBeInViewport();
    expect(await label.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)).toBe(true);
    expect(await toolbar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await expect(label).toHaveCSS("font-size", width < 360 ? "11px" : "12px");
    const gap = await toolbar.locator("button:visible, summary:visible").evaluateAll(controls => {
      const boxes = controls.map(control => control.getBoundingClientRect()).sort((a,b) => a.left - b.left);
      return Math.min(...boxes.slice(1).map((box,i) => box.left - boxes[i].right));
    });
    expect(gap).toBeGreaterThanOrEqual(width >= 390 ? 8 : 4);
    await toolbar.screenshot({path:info.outputPath("Pi" + width + ".png"),scale:"css"});
  }
});

test("quick replies can be edited and reordered without triggering the microphone or sending", async ({page}, info) => {
  await page.addInitScript(() => {
    for (const key of ["SpeechRecognition", "webkitSpeechRecognition"])
      Object.defineProperty(window, key, { value: undefined, configurable: true });
  });
  const {agentPosts} = await mockRunningSession(page, undefined, {busy:false});
  const modal = page.getByRole("dialog");
  const open = async () => {
    await page.getByRole("button", {name:"Add to chat", exact:true}).click();
    await expect(modal.getByText(/Voice|Dictation/i)).toHaveCount(0);
    await modal.getByRole("button", {name:"Quick replies",exact:true}).click();
    await expect(modal.getByLabel("Reply draft")).toHaveCount(0);
  };
  await open();
  await modal.getByLabel("Edit quick replies").click();
  await modal.getByLabel("Reply 1", {exact:true}).fill("继续实现");
  await modal.getByLabel("Remove reply 2").click();
  await modal.getByText("Add reply").click();
  await modal.getByLabel("Reply 4", {exact:true}).fill("请先运行测试");
  await modal.getByLabel("Move reply 4 up").click();
  await modal.screenshot({path:info.outputPath("edit-replies.png"),scale:"css"});
  await modal.getByText("Save replies").click();
  await modal.getByRole("button",{name:"Close", exact:true}).click();
  await page.reload();
  await open();
  await expect(modal.locator(".voice-replies button")).toHaveText(["继续实现","先暂停，等我确认","请先运行测试","总结当前进度和剩余任务"]);
  await modal.getByText("请先运行测试").click();
  await expect(page.getByRole("textbox").last()).toHaveValue("请先运行测试");
  await page.getByRole("button",{name:"Dictate message"}).click();
  await modal.getByText("继续实现").click();
  await expect(modal.getByLabel("Reply draft")).toHaveValue("继续实现");
  await modal.getByLabel("Edit quick replies").click();
  await modal.getByLabel("Remove reply 1").click();
  await modal.getByText("Cancel").click();
  await expect(modal.getByText("继续实现",{exact:true}).first()).toBeVisible();
  await expect(modal.getByLabel("Reply draft")).toHaveValue("继续实现");
  expect(agentPosts.some(p=>["prompt","steer","follow_up"].includes(String(p.type)))).toBe(false);
});
