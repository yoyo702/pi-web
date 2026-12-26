import { expect, test } from "./support/test";
import { createHub, project, startMachine } from "./support/hub";

test("Hub combines machines, searches message text, opens tasks and reads saved copies when a node goes offline", async ({ page, browser }, info) => {
  test.setTimeout(150000);
  const port = Number(process.env.PI_WEB_E2E_PORT ?? "30142") + 390;
  const nodes = await Promise.all([startMachine({}), startMachine({})]);
  const hub = createHub(port, port + 2, nodes.map((m, i) => ({ name: "node" + i, address: m.address })), ".next-hub-conversations-e2e", "hub");
  try {
    for (const [i, node] of nodes.entries()) {
      const session = { id: "same-id", cwd: "/repo", name: "Title " + i, path: "/repo/chat.jsonl", messageCount: 2, firstMessage: "Task", created: "2026-01-01", modified: "2026-01-01" };
      node.setSummary({ projects: [project("/repo", "repo", { state: "working", working: 1 })] });
      const route = (path: string, body: unknown) => node.route(path, (_, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      });
      for (const path of ["/api/agent/running/events", "/api/agent/same-id/events"]) {
        node.route(path, (_, res) => {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(": connected\n\n");
        });
      }
      route("/api/project-groups", { groups: [] });
      route("/api/favorites", { favorites: [{ id: session.id, kind: "pi", cwd: session.cwd, title: "Star " + i, favoritedAt: 123 }] });
      route("/api/favorites/projects", { projects: [] });
      route("/api/projects", { id: "catalog", revision: 1, projects: [{ projectRoot: "/repo", label: "repo" }] });
      route("/api/sessions/same-id", { sessionId: session.id, info: session, filePath: session.path, tree: [], leafId: "tip",
        context: { messages: [{ role: "user", content: "Question " + i, timestamp: 1 },
          { role: "assistant", content: [{type: "text", text: "Live answer " + i}], timestamp: 2, stopReason: "stop" }],
          entryIds: ["user", "tip"], model: { provider: "test", modelId: "test" }, thinkingLevel: "medium" } });
      route("/api/sessions/same-id/state", { running: false });
      route("/api/agent/same-id", { success: true, data: [] });
      route("/api/models", { modelList: [], models: {} });
      route("/api/cwd/validate", { success: true, cwd: "/repo" });
      route("/api/sessions", { sessions: [session], runningSessionIds: ["same-id"] });
      for (const kind of ["codex", "claude"]) route("/api/" + kind + "/sessions", { sessions: [] });
      route("/api/home", { home: "/repo", version: "1.2.3", changed: i ? ["server/example.cjs"] : [], apiVersion: 2, capabilities: { btw: true, sessionRevision: i === 0, codexSync: i === 1 } });
      route("/api/agent/running", { messages: [{ type: "running", runningSessionIds: ["same-id"] }] });
      route("/api/message-search", { results: [{ ...session, title: session.name, projectRoot: "/repo", lastActive: 123, provider: "pi", snippet: "matched text " + i, matches: 1 }] });
      route("/api/sessions/same-id/context", { context: { messages: [
        { role: "user", content: "Saved question " + i }, { role: "assistant", content: [{ type: "thinking", text: "hidden thought" }, { type: "text", text: "Saved answer " + i }] },
        { role: "toolResult", content: "hidden tool" },
      ] } });
    }
    await hub.start();
    await hub.signIn(page.request);
    await page.setViewportSize({ width: 1280, height: 800 });
    const paths: string[] = [];
    const errors: string[] = [];
    page.on("request", request => paths.push(request.url()));
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(hub.url + "/hub");
    await page.getByLabel("Projects and sessions").click();
    const panel = page.getByRole("dialog", { name: "Projects and machines" });
    const button = (name: string) => panel.getByRole("button", { name, exact: true });
    await button("Manage machines…").click();
    const manage = page.getByRole("dialog", { name: "Machines" });
    await expect(manage.getByLabel("node1 status")).toContainText("Restart needed");
    await expect(manage.getByLabel("node0 status")).toContainText("No restart needed");
    await expect(manage.getByLabel("node0 status")).toContainText("v1.0.0");
    await expect(manage.getByLabel("node0 status")).toContainText("Supported");
    await expect(manage.getByLabel("node0 status")).toContainText("0/4096 records");
    await expect(manage.getByLabel("node1 status")).toContainText("Pi syncLegacy mode");
    await expect(manage.getByLabel("node1 status")).toContainText("Codex syncSupported");
    await expect(manage.getByLabel("node1 status")).toContainText("Claude syncNot reported");
    await manage.getByRole("button", { name: "Done" }).click();
    await page.getByLabel("Projects and sessions").click();
    await button("Tasks").click();
    await expect(panel.getByRole("list", { name: "Tasks" }).locator(".hub-conversation-row")).toHaveCount(2, { timeout: 30000 });
    await expect(page.locator("iframe")).toHaveCount(0);
    await expect(page.locator(".hub-workspace")).toHaveAttribute("data-machine", "node0");
    await button("Running").click();
    await expect(panel.getByText("Title 1")).toBeVisible();
    await button("Recent sessions").click();
    await expect(panel.getByRole("list", { name: "Recent sessions" }).locator("li")).toHaveCount(2);
    await button("★ Favorites").click();
    await expect(panel.getByText("Star 0", { exact: true })).toBeVisible();
    await expect(panel.getByText("Star 1", { exact: true })).toBeVisible();
    await button("Search message text").click();
    await panel.getByRole("searchbox").fill("matched");
    await expect(panel.getByText("matched text 1")).toBeVisible({ timeout: 15000 });
    await expect(panel.getByText("matched text 0")).toBeVisible();
    const save = button("Save offline copy of Title 1");
    await save.dispatchEvent("pointerdown", { pointerId: 4, pointerType: "touch", isPrimary: true, button: 0 });
    await expect(page.locator(".control-hint")).toContainText("offline reading");
    await save.dispatchEvent("pointerup", { pointerId: 4, pointerType: "touch" });
    await save.dispatchEvent("click");
    await expect(panel.getByText(/Saved on this browser/)).toHaveCount(0);
    await save.click();
    await expect(panel.getByText(/Saved on this browser/)).toBeVisible();
    // Same id, path and project on both machines. Open a live conversation
    // from each, including a cross-machine switch via the task results.
    await button("Tasks").click();
    await panel.getByText("Title 1", { exact: true }).click();
    await expect(page.locator(".hub-workspace")).toHaveAttribute("data-machine", "node1", { timeout: 20000 });
    await expect(page.getByText("Live answer 1", { exact: true })).toBeVisible({ timeout: 15000 });
    const input = page.getByPlaceholder(/Message… Type|Steer now/);
    const draft = async (edit: Record<string,string> = {}) => {
      const response = await page.request.post(hub.url + "/api/hub/drafts", {
        headers: { origin: hub.url }, data: { machineId: "node1", key: "same-id", ...edit },
      });
      expect(response.ok()).toBe(true);
      return response.json();
    };
    await input.fill("Draft for node 1 only");
    await expect.poll(async () => (await draft()).value).toBe("Draft for node 1 only");
    // A second signed-in browser has no access to the first device's IndexedDB.
    const other = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    try {
      await hub.signIn(other.request);
      const phone = await other.newPage();
      await phone.goto(hub.url + "/hub");
      await phone.getByLabel("Projects and sessions").click();
      const switcher = phone.getByRole("dialog", { name: "Projects and machines" });
      await switcher.getByRole("button", { name: "Recent sessions", exact: true }).click();
      await switcher.getByText("Title 1", { exact: true }).click();
      const otherInput = phone.getByPlaceholder(/Message… Type|Steer now/);
      await expect(otherInput).toHaveValue("Draft for node 1 only", { timeout: 15000 });
      await phone.setViewportSize({ width: 390, height: 812 });
      await otherInput.fill("Live phone edit");
      await expect(input).toHaveValue("Live phone edit", { timeout: 8000 });
      await page.context().setOffline(true);
      await input.fill("Desktop edit");
      await otherInput.fill("Phone edit");
      await expect.poll(async () => (await hub.api<{value: string}>(other.request, "POST", "drafts",
        { machineId: "node1", key: "same-id" })).value).toBe("Phone edit");
    } finally {
      await page.context().setOffline(false);
      await other.close();
    }
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByText("Phone edit", { exact: true })).toBeVisible();
    await expect(input).toHaveValue("Desktop edit");
    await page.getByRole("button", { name: "Use other draft" }).click();
    await expect(input).toHaveValue("Phone edit");
    await input.fill("Draft for node 1 only");
    await expect.poll(async () => (await draft()).value).toBe("Draft for node 1 only");
    await expect.poll(() => page.evaluate(async () => (await indexedDB.databases()).some(db => db.name === "node:node1:pi-web-unsent"))).toBe(true);
    await expect(page.locator("iframe")).toHaveCount(0);
    await page.getByLabel("Projects and sessions").click();
    await button("Tasks").click();
    await panel.getByText("Title 0", { exact: true }).click();
    await expect(page.locator(".hub-workspace")).toHaveAttribute("data-machine", "node0", { timeout: 20000 });
    await expect(page.getByText("Live answer 0", { exact: true })).toBeVisible({ timeout: 15000 });
    await expect(page.getByText("Live answer 1", { exact: true })).toHaveCount(0);
    await expect(input).toHaveValue("");
    // Check the actual content edge. A fixed mobile drawer can look correct
    // even when its parent has collapsed to the intrinsic height of the chat.
    const checkBottom = async (mobile: boolean) => {
      await expect.poll(() => page.evaluate(isMobile => {
        const edge = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
        const bar = edge(isMobile ? ".mobile-main-nav" : ".hub-bar");
        const pages = edge(".hub-pages");
        const workspace = edge(".hub-workspace");
        const sidebar = edge(".sidebar-container.sidebar-open > div:last-child");
        const rail = edge(".project-rail");
        if (!bar || !pages || !workspace || !sidebar || !sidebar.width) return -1;
        return Math.round(Math.max(
          Math.abs(workspace.bottom - pages.bottom),
          Math.abs(sidebar.bottom - bar.top),
          isMobile ? Math.abs(bar.bottom - pages.bottom) : Math.abs((rail?.bottom ?? 0) - bar.top),
        ));
      }, mobile)).toBe(0);
    };
    await checkBottom(false);
    await page.setViewportSize({ width: 390, height: 812 });
    await expect(page.getByRole("navigation", { name: "Mobile navigation" })).toHaveCount(1);
    await expect(page.locator("iframe")).toHaveCount(0);
    await page.locator(".mobile-main-nav").getByLabel("Files").click();
    await checkBottom(true);
    await page.locator(".sidebar-open").evaluate(async el => {
      await Promise.all(el.getAnimations().map(animation => animation.finished));
    });
    await page.screenshot({ path: info.outputPath("native-mobile.png") });
    await page.setViewportSize({ width: 320, height: 640 });
    await page.locator(".mobile-main-nav").getByLabel("Agents").click();
    await checkBottom(true);
    await page.locator(".hub-shell").evaluate(el => { el.style.paddingBottom = "34px"; });
    await checkBottom(true);
    await page.locator(".hub-shell").evaluate(el => { el.style.removeProperty("padding-bottom"); });
    await page.setViewportSize({ width: 1280, height: 800 });
    await checkBottom(false);
    await page.getByLabel("Projects and sessions").click();
    await button("Saved").click();
    await nodes[1].close();
    await panel.getByText("Title 1", { exact: true }).click();
    await expect(panel.getByText("Saved answer 1")).toBeVisible();
    await expect(panel).not.toContainText("hidden");
    await expect(button("Open live conversation")).toHaveCount(0, { timeout: 15000 });
    await page.screenshot({ path: info.outputPath("saved.png") });
    await button("Remove saved copy").click();
    await expect(panel.getByText("No saved conversations yet.")).toBeVisible();
    await button("Tasks").click();
    await panel.getByText("Title 0", { exact: true }).click({ timeout: 30000 });
    await expect(panel).toBeHidden();
    await expect.poll(() => paths.some(url => url.includes("/api/hub/nodes/node0/api/sessions/same-id?")), { timeout: 15000 }).toBe(true);
    expect(paths.filter(url => url.startsWith("http") && new URL(url).origin !== hub.url)).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await hub.stop();
    await Promise.all(nodes.map(node => node.close()));
  }
});
