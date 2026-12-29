// The message box every chat shares: the same keys, lists, files and controls whichever agent it writes to.
import type { Page } from "@playwright/test";
import { expect, test } from "./support/test";
import { mockRunningSession } from "./support/mock-running-session";
import { openProject } from "./support/bots";

const FILES = ["package.json", "src/app.ts", "src/pages/home.tsx"];
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFNkAAAAASUVORK5CYII=";

async function open(page: Page, engine: "Pi" | "Claude" | "Codex") {
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
  await page.route("**/api/file-index?*", (route) => route.fulfill({ json: { files: FILES, truncated: false } }));
  if (engine === "Pi") {
    await mockRunningSession(page, undefined, { busy: false, entryIds: ["u1", "a1", "u2", "tip"], messages: [
      { role: "user", content: "first task", timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: "Working on it" }], stopReason: "stop", timestamp: 2 },
      { role: "user", content: "/compact shortly", timestamp: 3 }, { role: "assistant", content: [{ type: "text", text: "Working on it" }], stopReason: "stop", timestamp: 4 },
    ] });
  } else {
    await page.route("**/api/claude/chat/commands?*", (route) => route.fulfill({ json: { commands: [{ name: "context", description: "Show usage" }, { name: "review" }, { name: "security-review" }] } }));
    await page.route("**/api/codex/models?*", (route) => route.fulfill({ json: { result: { data: [] } } }));
    await openProject(page, "/tmp", "Shared tmp");
    await page.goto("/");
    await page.getByRole("navigation", { name: "Sidebar modules" }).getByRole("button", { name: "Agents" }).click();
    await page.getByRole("button", { name: `New ${engine} chat` }).click();
  }
  const composer = page.locator(".composer:visible");
  await expect(composer).toHaveCount(1);
  return { composer, input: composer.getByRole("textbox") };
}

for (const engine of ["Pi", "Claude", "Codex"] as const) test(`${engine}: files, commands, growing text and dropped files work the same`, async ({ page, isMobile }) => {
  test.skip(isMobile, "keys and dragging");
  const { composer, input } = await open(page, engine);

  await input.pressSequentially("look at @app");
  const files = composer.getByRole("listbox", { name: "Files" });
  await expect(files.getByRole("option")).toHaveText([/app\.ts\s*src\//]);
  await input.press("Enter");
  await expect(input).toHaveValue("look at @src/app.ts ");
  await expect(files).toHaveCount(0);
  // A folder stays open, to go on into it.
  await input.pressSequentially("@pages");
  await files.getByRole("option", { name: /^pages\// }).click();
  await expect(input).toHaveValue("look at @src/app.ts @src/pages/");
  await expect(files.getByRole("option", { name: /home\.tsx/ })).toBeVisible();
  await input.press("Escape");
  await expect(files).toHaveCount(0);

  await input.fill("/bt");
  await expect(composer.getByRole("listbox", { name: "Commands" }).getByRole("option", { name: /^\/btw/ })).toHaveAttribute("aria-selected", "true");
  await input.press("Escape");

  await input.fill("one");
  const low = (await input.boundingBox())!.height;
  await input.fill("one\ntwo\nthree\nfour");
  expect((await input.boundingBox())!.height).toBeGreaterThan(low + 40);
  await input.fill("Keep this");
  expect((await input.boundingBox())!.height).toBe(low);

  const drop = async (name: string, type: string, body: string) => {
    const transfer = await page.evaluateHandle(([name, type, body]) => { const data = new DataTransfer(); data.items.add(new File([Uint8Array.from(atob(body), (char) => char.charCodeAt(0))], name, { type })); return data; }, [name, type, body]);
    const target = page.locator(engine === "Pi" ? ".pi-chat:visible" : ".agent-chat:visible");
    await target.dispatchEvent("dragenter", { dataTransfer: transfer });
    await expect(page.getByText("Drop images or text files to add them")).toBeVisible();
    await target.dispatchEvent("drop", { dataTransfer: transfer });
    await expect(page.getByText("Drop images or text files to add them")).toHaveCount(0);
  };
  await drop("notes.txt", "text/plain", btoa("from a file"));
  await expect(input).toHaveValue('Keep this\n\n<file name="notes.txt">\nfrom a file\n</file>');
  await drop("pixel.png", "image/png", PNG);
  await expect(composer.getByRole("img", { name: "Attachment 1" })).toBeVisible();
  await drop("archive.zip", "application/zip", btoa("PK\0\0"));
  await expect(composer.getByRole("alert")).toContainText("archive.zip is not a text file");
  await composer.getByRole("button", { name: "Remove attachment 1" }).click();
  await expect(composer.getByRole("img")).toHaveCount(0);
});

test("Pi: arrows step through earlier messages, and a command that is written out is sent", async ({ page, isMobile }) => {
  test.skip(isMobile, "keys");
  const { composer, input } = await open(page, "Pi");
  await input.click();
  for (const text of ["/compact shortly", "first task", "first task"]) { await input.press("ArrowUp"); await expect(input).toHaveValue(text); }
  await input.press("ArrowDown");
  await expect(input).toHaveValue("/compact shortly");
  await input.press("ArrowDown");
  await expect(input).toHaveValue("");

  const posted: string[] = [];
  page.on("request", (request) => { if (request.method() === "POST" && /\/api\/agent\//.test(request.url())) posted.push(request.postDataJSON()?.type); });
  await input.fill("/comp");
  await input.press("Enter");
  await expect(input).toHaveValue("/compact ");
  await input.fill("/compact");
  await expect(composer.getByRole("listbox", { name: "Commands" })).toBeVisible();
  await input.press("Enter");
  await expect.poll(() => posted).toContain("compact");
  await expect(input).toHaveValue("");
});

test("Pi: messages, the message box and the chat's name share one column, also in a short chat", async ({ page, isMobile }) => {
  test.skip(isMobile, "the minimap is on desktop");
  const { composer } = await open(page, "Pi");
  const middle = async (locator: ReturnType<Page["locator"]>) => { const box = (await locator.boundingBox())!; return box.x + box.width / 2; };
  const at = await middle(composer);
  expect(Math.abs(await middle(page.locator("[data-reading-viewport]")) - at)).toBeLessThan(1.5);
  expect(Math.abs(await middle(page.getByRole("button", { name: "Locate current session in list" })) - at)).toBeLessThan(1.5);
});

test("Claude: Enter takes the marked command, a typed model sends nothing, and menus work with keys", async ({ page, isMobile }) => {
  test.skip(isMobile, "keys");
  const { composer, input } = await open(page, "Claude"), sent: string[] = [];
  page.on("request", (request) => { if (request.method() === "POST" && /\/api\/claude\/chat/.test(request.url())) sent.push(request.url()); });
  await input.fill("/review");
  const commands = composer.getByRole("listbox", { name: "Commands" });
  await expect(commands.getByRole("option", { name: "/review", exact: true })).toHaveAttribute("aria-selected", "true");
  await input.press("ArrowDown");
  const marked = commands.getByRole("option", { selected: true });
  await expect(marked).toHaveText(/security-review/);
  expect(await input.getAttribute("aria-activedescendant")).toBe(await marked.getAttribute("id"));
  await input.press("Enter");
  await expect(input).toHaveValue("/security-review ");

  await input.fill("Not yet");
  await composer.getByRole("button", { name: "Default model" }).click();
  const models = page.getByRole("dialog", { name: "Model" });
  await models.getByLabel("Model ID").fill("claude-test-1");
  await models.getByRole("button", { name: "Use" }).click();
  await expect(composer.getByRole("button", { name: /claude-test-1/ })).toBeVisible();
  await expect(input).toHaveValue("Not yet");
  expect(sent).toEqual([]);

  const permissions = composer.getByRole("button", { name: "Permissions" });
  await permissions.focus();
  await page.keyboard.press("Enter");
  const options = page.getByRole("listbox", { name: "Permissions" }).getByRole("option");
  await expect(options.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(options.nth(1)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(permissions).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(options.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(options).toHaveCount(0);
  await expect(permissions).toBeFocused();
});

test("a copied image file is attached although its name comes with it, and text from a document stays text", async ({ page, isMobile }) => {
  test.skip(isMobile, "the same box");
  const { composer, input } = await open(page, "Codex");
  const paste = (text: string) => input.evaluate((element, [text, png]) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(png), (char) => char.charCodeAt(0))], "shot.png", { type: "image/png" }));
    data.setData("text/plain", text);
    return element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, [text, PNG]);
  expect(await paste("Total 3")).toBe(true);
  await expect(composer.getByRole("img")).toHaveCount(0);
  expect(await paste("shot.png")).toBe(false);
  await expect(composer.getByRole("img", { name: "Attachment 1" })).toBeVisible();
});
