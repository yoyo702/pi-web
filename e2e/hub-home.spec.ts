import { expect, test } from "./support/test";
import { createHub, project, startMachine } from "./support/hub";

type Chat = { id: string; cwd: string; name: string; modified: string };
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

/** The phone's home page of the Hub, over two machines with several projects. */
test("on a phone the Hub has a home page, and its chats are a swipe apart", async ({ page, isMobile }, info) => {
  test.skip(!isMobile, "The phone's layout");
  test.setTimeout(150_000);
  const port = Number(process.env.PI_WEB_E2E_PORT ?? "30142") + 450;
  const chats: Record<string, Chat[]> = {
    studio: [
      { id: "shop-now", cwd: "/shop", name: "Refund button", modified: minutesAgo(4) }, { id: "shop-old", cwd: "/shop", name: "Checkout copy", modified: minutesAgo(90) },
      { id: "shop-older", cwd: "/shop", name: "Cart icons", modified: minutesAgo(300) }, { id: "docs-1", cwd: "/docs", name: "Write the guide", modified: minutesAgo(30) },
    ],
    server: [{ id: "api-1", cwd: "/api", name: "Slow query", modified: minutesAgo(1) }],
  };
  const nodes = await Promise.all([startMachine({}), startMachine({})]);
  const hub = createHub(port, port + 2, nodes.map((node, index) => ({ name: ["studio", "server"][index], address: node.address })), ".next-hub-conversations-e2e", "hub");
  try {
    for (const [index, node] of nodes.entries()) {
      const list = chats[["studio", "server"][index]], roots = [...new Set(list.map(({ cwd }) => cwd))];
      const sessions = list.map((chat) => ({ ...chat, path: `${chat.cwd}/${chat.id}.jsonl`, messageCount: 2, firstMessage: chat.name, created: chat.modified }));
      const route = (path: string, body: unknown) => node.route(path, (_, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      });
      node.setSummary({ projects: roots.map((root) => project(root, root.slice(1), root === "/docs" ? { state: "approval", approval: 1 } : {})) });
      for (const path of ["/api/agent/running/events", ...sessions.map(({ id }) => `/api/agent/${id}/events`)]) node.route(path, (_, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": connected\n\n");
      });
      route("/api/project-groups", { groups: [] });
      route("/api/favorites", { favorites: [] });
      route("/api/favorites/projects", { projects: [] });
      route("/api/projects", { id: "catalog", revision: 1, projects: roots.map((projectRoot) => ({ projectRoot, label: projectRoot.slice(1) })) });
      route("/api/sessions", { sessions, runningSessionIds: [] });
      for (const session of sessions) {
        route(`/api/sessions/${session.id}`, { sessionId: session.id, info: session, filePath: session.path, tree: [], leafId: "tip", context: {
          messages: [{ role: "user", content: `Ask ${session.name}`, timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: `Answer for ${session.name}` }], timestamp: 2, stopReason: "stop" }],
          entryIds: ["user", "tip"], model: { provider: "test", modelId: "test" }, thinkingLevel: "medium" } });
        route(`/api/sessions/${session.id}/state`, { running: false });
        route(`/api/agent/${session.id}`, { success: true, data: [] });
      }
      for (const kind of ["codex", "claude"]) route(`/api/${kind}/sessions`, { sessions: [] });
      route("/api/models", { modelList: [], models: {} });
      node.route("/api/cwd/validate", (request, res) => {
        let body = "";
        request.on("data", (chunk) => { body += chunk; }).on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, cwd: JSON.parse(body).cwd }));
        });
      });
      route("/api/git/status", { branch: "main", files: [] });
      route("/api/home", { home: "/", version: "1.2.3", changed: [], apiVersion: 2, capabilities: {} });
      route("/api/agent/running", { messages: [{ type: "running", runningSessionIds: [] }, { type: "notifications", notifications: index ? [] : [
        { kind: "pi", event: "approval", id: "n1", targetId: "docs-1", cwd: "/docs", projectRoot: "/docs", title: "Write the guide", detail: "Publish the page?", createdAt: Date.now() - 60_000, replyPending: true },
      ] }] });
    }
    await hub.start();
    await hub.signIn(page.request);
    await page.goto(`${hub.url}/hub`);

    const nav = page.getByRole("navigation", { name: "Mobile navigation" }), button = (label: string) => nav.getByRole("button", { name: label });
    const home = page.getByRole("region", { name: "Home", exact: true }), answer = (name: string) => page.getByText(`Answer for ${name}`, { exact: true });
    await expect(nav.getByRole("button")).toHaveCount(4, { timeout: 60_000 });
    await expect(nav.getByLabel("1 waiting for you")).toBeVisible();
    await button("Home").tap();
    await expect(home.getByRole("heading", { level: 1 })).toHaveText("1 needs you");
    await expect(button("Home")).toHaveAttribute("aria-pressed", "true");
    const waiting = home.getByRole("list", { name: "Waiting for you" }).getByRole("button");
    await expect(waiting).toHaveCount(1);
    await expect(waiting).toContainText("Write the guide");
    // Projects of both machines, the busiest first, each with its latest two chats.
    const projects = home.getByRole("list", { name: "Projects" });
    await expect(projects.locator(".hub-home-project strong")).toHaveText(["api", "shop", "docs"]);
    await expect(projects.getByRole("button", { name: "Refund button" })).toBeVisible();
    await expect(projects.getByRole("button", { name: "Checkout copy" })).toBeVisible();
    await expect(projects.getByRole("button", { name: "Cart icons" })).toHaveCount(0);
    expect(await home.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await expect.poll(async () => { const box = (await home.boundingBox())!; return box.y + box.height; }).toBeLessThanOrEqual((await nav.boundingBox())!.y + 1);
    await page.screenshot({ path: info.outputPath("home.png"), animations: "disabled" });

    // One tap to a chat, on whichever machine.
    await projects.getByRole("button", { name: "Refund button" }).tap();
    await expect(home).toHaveCount(0);
    await expect(answer("Refund button")).toBeVisible({ timeout: 30_000 });
    await button("Home").tap();
    await projects.getByRole("button", { name: "Slow query" }).tap();
    await expect(answer("Slow query")).toBeVisible({ timeout: 30_000 });
    await button("Home").tap();
    await waiting.tap();
    await expect(answer("Write the guide")).toBeVisible({ timeout: 30_000 });

    // A swipe along the buttons goes back through them, also to the other machine, and forth again.
    const swipe = async (dx: number, before?: () => Promise<void>) => {
      const box = (await nav.boundingBox())!, y = box.y + box.height / 2, x = box.x + box.width / 2 - dx / 2;
      const client = await page.context().newCDPSession(page);
      const touch = (type: string, points: { x: number; y: number }[]) => client.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints: points });
      await touch("touchStart", [{ x, y }]);
      for (let step = 1; step <= 6; step++) await touch("touchMove", [{ x: x + dx * step / 6, y }]);
      await before?.();
      await touch("touchEnd", []);
      await client.detach();
    };
    await swipe(120, async () => {
      await expect(page.locator(".phone-swipe")).toHaveText(/api · Slow query/);
      await page.screenshot({ path: info.outputPath("swipe.png"), animations: "disabled" });
    });
    await expect(answer("Slow query")).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(".phone-swipe")).toHaveCount(0);
    await expect(home).toHaveCount(0);
    await swipe(-120);
    await expect(answer("Write the guide")).toBeVisible({ timeout: 30_000 });
    await swipe(-120, async () => { await expect(page.locator(".phone-swipe")).toHaveText(/This is the latest chat/); });
    await expect(answer("Write the guide")).toBeVisible();

    // Back: closes what is open first, then leads home, and from there to the chat again.
    await button("Files").tap();
    await expect(button("Files")).toHaveAttribute("aria-pressed", "true");
    await page.waitForTimeout(400);
    await page.goBack();
    await expect(button("Files")).toHaveAttribute("aria-pressed", "false");
    await expect(home).toHaveCount(0);
    await button("Files").tap();
    await button("Files").tap();
    await expect(button("Files")).toHaveAttribute("aria-pressed", "false");
    await page.waitForTimeout(400);
    await expect(home).toHaveCount(0);
    await page.goBack();
    await expect(home).toBeVisible();
    await page.waitForTimeout(400);
    await page.goBack();
    await expect(home).toHaveCount(0);
    await expect(answer("Write the guide")).toBeVisible();

    // The project's name on top leads there too; holding a project shows what else can be done with it.
    await page.getByRole("button", { name: "Switch project", exact: true }).tap();
    const shop = (await home.getByRole("button", { name: "studio · shop" }).boundingBox())!, client = await page.context().newCDPSession(page);
    await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: shop.x + 40, y: shop.y + 20 }] });
    const sheet = page.getByRole("dialog", { name: "shop actions" });
    await expect(sheet).toBeVisible();
    await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.screenshot({ path: info.outputPath("sheet.png"), animations: "disabled" });
    await sheet.getByRole("button", { name: "Add to favorites" }).tap();
    await expect(home.getByRole("button", { name: "studio · shop" }).getByLabel("Favorite")).toBeVisible();

    await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: shop.x + 40, y: shop.y + 20 }] });
    await expect(sheet).toBeVisible();
    await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(400);
    await page.goBack();
    await expect(sheet).toHaveCount(0);
    await expect(home).toBeVisible();

    // The panel with everything else stays reachable, and comes back here.
    await home.getByRole("button", { name: "Machines and more" }).tap();
    const panel = page.getByRole("dialog", { name: "Projects and machines" });
    await expect(panel.getByRole("button", { name: "Add machine…" })).toBeVisible();
    await panel.getByRole("button", { name: "Close" }).tap();
    await expect(home).toBeVisible();
    await button("Chats").tap();
    await expect(home).toHaveCount(0);
    await expect(button("Chats")).toHaveAttribute("aria-pressed", "true");
  } finally {
    await hub.stop();
    await Promise.all(nodes.map((node) => node.close()));
  }
});
