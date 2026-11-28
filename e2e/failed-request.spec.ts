import { expect, test } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";

test("a failed message opens its saved provider request, copies it, closes with Escape and survives reload", async ({ page }, testInfo) => {
  const message = { role: "assistant", content: [], timestamp: 123, provider: "test", model: "model", stopReason: "error",
    errorMessage: "This request was blocked as it seems to violate Anthropic's Terms of Service restrictions on reverse engineering or duplicating model outputs." };
  let reads = 0;
  let failed = false;
  await page.route(`**/api/sessions/${session.id}/request?*`, async (route) => {
    reads++;
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("timestamp")).toBe("123");
    expect(query.get("provider")).toBe("test");
    expect(query.get("model")).toBe("model");
    await route.fulfill({ json: { diagnostic: { version: 1, ...message, error: message.errorMessage, capturedAt: 456, truncated: false,
      payload: { system: "<script>effective project instructions</script>", messages: [{ role: "user", content: "exact failed prompt" }], tools: [{ name: "read" }] } } } });
  });
  await mockRunningSession(page, undefined, { busy: false, detailRespond: () => failed ? ({ status: 200, json: {
    sessionId: session.id, filePath: session.path, info: session, leafId: "failed-entry", tree: [],
    context: { messages: [{ role: "user", content: "Start the task", timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: "Working on it" }], timestamp: 2 }, message], entryIds: ["user-1", "tip", "failed-entry"], thinkingLevel: "medium" },
  } }) : null });
  failed = true;
  await page.reload();
  const view = page.getByRole("button", { name: "View request", exact: true });
  await expect(view).toBeVisible();
  expect(reads).toBe(0);
  await view.click();
  const dialog = page.getByRole("dialog", { name: "Failed request" });
  await expect(dialog).toContainText("exact failed prompt");
  await expect(dialog).toContainText("<script>effective project instructions</script>");
  await page.screenshot({ path: testInfo.outputPath("request-details.png") });
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => {
      (window as unknown as { copiedRequest: string }).copiedRequest = text;
    } } });
  });
  await dialog.getByRole("button", { name: "Copy request", exact: true }).click();
  expect(await page.evaluate(() => JSON.parse((window as unknown as { copiedRequest: string }).copiedRequest).messages[0].content)).toBe("exact failed prompt");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(view).toBeFocused();
  await page.reload();
  await view.click();
  await expect(dialog).toContainText("exact failed prompt");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await view.click();
  await expect(dialog).toContainText("exact failed prompt");
});

test("old failed messages explain missing capture; a failed read can be retried without resending", async ({ page }) => {
  let unavailable = true;
  let failed = false;
  await page.route(`**/api/sessions/${session.id}/request?*`, async (route) => {
    await route.fulfill(unavailable ? { status: 503, json: { error: "Request storage unavailable" } } : { json: { diagnostic: null } });
  });
  const { agentPosts } = await mockRunningSession(page, undefined, { busy: false, detailRespond: () => failed ? ({ status: 200, json: {
    sessionId: session.id, filePath: session.path, info: session, leafId: "failed-entry", tree: [], context: {
      messages: [{ role: "user", content: "Start", timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: "Working on it" }], timestamp: 2 }, { role: "assistant", content: [], timestamp: 123, provider: "test", model: "model", stopReason: "error", errorMessage: "blocked" }],
      entryIds: ["user-1", "tip", "failed-entry"], thinkingLevel: "medium",
    },
  } }) : null });
  failed = true;
  await page.reload();
  await page.getByRole("button", { name: "View request", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Failed request" });
  await expect(dialog).toContainText("Request storage unavailable");
  unavailable = false;
  await dialog.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(dialog).toContainText("No saved request is available");
  expect(agentPosts.filter((post) => post.type === "prompt")).toEqual([]);
});
