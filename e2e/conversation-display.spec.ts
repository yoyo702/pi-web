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
