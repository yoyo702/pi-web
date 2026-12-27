import { test, expect } from "./support/test";
import { mockRunningSession } from "./support/mock-running-session";

test("large session keeps every reading target and mounts nearby messages", async ({ page }) => {
  const entryIds = Array.from({ length: 600 }, (_, i) => "row" + i);
  await mockRunningSession(page, undefined, {
    busy: false,
    entryIds,
    messages: entryIds.map((id, i) =>
      i % 2
        ? {
            role: "assistant",
            stopReason: "stop",
            timestamp: i + 1,
            content: [
              { type: "text", text: i === 599 ? "Working on it" : id + " **result**\n\n" + "content ".repeat(60) },
            ],
          }
        : { role: "user", content: id, timestamp: i + 1 },
    ),
  });
  const rows = page.locator("[data-readable]");
  await expect(rows).toHaveCount(entryIds.length);
  await rows.last().evaluate((el) => el.scrollIntoView());
  await expect(rows.last()).toContainText("Working on it");
  await expect.poll(() => page.locator("[data-readable] *").count()).toBeLessThan(4000);
  console.log("Mounted descendants", await page.locator("[data-readable] *").count());
  await page.getByRole("button", { name: "Add to chat", exact: true }).click();
  const outline = page.getByRole("dialog");
  await outline.getByText("Conversation outline").click();
  await outline.getByRole("searchbox").fill("row202");
  await outline.getByText("row202", { exact: true }).click();
  await expect(page.getByText("Jumped to prompt 102 of 300")).toBeVisible();
  await expect(rows.nth(202)).toHaveAttribute("data-outline-target", /.+/);
  await expect(rows.nth(202)).toContainText("row202");
  await expect(rows.nth(202)).toBeInViewport();
  await page.getByRole("button", { name: "Conversation display", exact: true }).click();
  await page.getByLabel("Keep all loaded messages for browser Find").check();
  await expect(rows.nth(3)).toContainText("row3");
  await expect(rows.nth(555)).toContainText("row555");
  await page.getByRole("button", { name: "Close display settings" }).click();
  await expect(rows.nth(202)).toBeInViewport();
});

test("explicit project output snapshots compare versions", async ({ page }) => {
  let revision = 0;
  await page.route("**/api/files/**/report.md?*", (route) =>
    route.fulfill({ json: { content: "line " + ++revision + "\n" } }),
  );
  await mockRunningSession(page, undefined, {
    busy: false,
    entryIds: ["u", "a"],
    messages: [
      { role: "user", content: "check", timestamp: 1 },
      {
        role: "assistant",
        stopReason: "stop",
        timestamp: 2,
        content: [{ type: "text", text: "Working on it\n\n[Report](./report.md)" }],
      },
    ],
  });
  await page.getByRole("button", { name: "Add to chat", exact: true }).click();
  await page.getByText("Conversation outputs", { exact: true }).click();
  await page.getByText(/Project library/).click();
  await page.getByRole("button", { name: "Pin file", exact: true }).click();
  const snapshot = page.getByRole("button", { name: "Snapshot", exact: true });
  await snapshot.click();
  await expect(page.getByText("Download", { exact: true })).toHaveCount(1);
  await snapshot.click();
  await page.getByText("Compare to latest").click();
  await expect(page.locator(".workbench-tools pre")).toContainText("-line 1");
  await expect(page.locator(".workbench-tools pre")).toContainText("+line 2");
  await page.getByLabel(/Auto-snapshot when/).check();
  await page
    .locator(".workbench-tools")
    .getByRole("button", { name: /report.md/ })
    .click();
  await page.getByRole("button",{name:"Open in panel"}).click();
  await expect(page.getByRole("dialog",{name:"Conversation outputs"})).toBeHidden();
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.keys(localStorage)
          .filter((k) => k.includes("outputs:v1:"))
          .some((k) => JSON.parse(localStorage.getItem(k)!)[0]?.versions.length >= 3),
      ),
    )
    .toBeTruthy();
});

test("mixed long history retains tool groups, attachments and the final reply", async ({ page }) => {
  const messages = Array.from({ length: 80 }, (_, i) => [
    {
      role: "user",
      content:
        i % 10
          ? "Request " + i
          : [
              { type: "text", text: "Request " + i },
              {
                type: "image",
                mimeType: "image/png",
                data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFNkAAAAASUVORK5CYII=",
              },
            ],
    },
    {
      role: "assistant",
      stopReason: "toolUse",
      content: [{ type: "toolCall", toolName: "read", toolCallId: "call" + i, input: { path: "README.md" } }],
    },
    {
      role: "toolResult",
      toolName: "read",
      toolCallId: "call" + i,
      isError: false,
      content: [{ type: "text", text: "Read result " + i }],
    },
    {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: i === 79 ? "Working on it" : "Final reply " + i }],
    },
  ])
    .flat()
    .map((m, i) => ({ ...m, timestamp: i + 1 }));
  await mockRunningSession(page, undefined, { busy: false, entryIds: messages.map((_, i) => "mixed" + i), messages });
  const last = page.locator('[data-entry-id="mixed319"]').first();
  await expect(last).toContainText("Working on it");
  const first = page.locator('[data-entry-id="mixed0"]').first();
  await first.evaluate((el) => el.scrollIntoView());
  await expect(first).toContainText("Request 0");
  await expect(first.locator("img").first()).toBeVisible();
  await expect(page.locator('[data-entry-id="mixed3"]').first()).toContainText("Final reply 0");
  await last.evaluate((el) => el.scrollIntoView());
  await expect(last).toBeInViewport();
});
