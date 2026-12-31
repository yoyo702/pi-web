import { expect, test } from "./support/test";
import { createHub, project, startMachine } from "./support/hub";

type Chat = { id: string; cwd: string; name: string; modified: string; here?: boolean };
const DAY = 24 * 60;
const LEAD = "/data/bots/lead-0a1b2c/workspace";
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
      { id: "cli-1", cwd: "/tools", name: "From a terminal elsewhere", modified: minutesAgo(2), here: false }, { id: "attic-1", cwd: "/attic", name: "Old idea", modified: minutesAgo(20 * DAY) },
      { id: "lead-1", cwd: LEAD, name: "Talk to Lead", modified: minutesAgo(3) },
    ],
    server: [{ id: "api-1", cwd: "/api", name: "Slow query", modified: minutesAgo(1) }],
  };
  const botTask = (state: string, title: string, minutes: number) => ({ kind: "pi", id: `lead-${state}`, cwd: LEAD, projectRoot: LEAD, title: `Lead · ${title}`, state, updatedAt: Date.now() - minutes * 60_000, botTask: true });
  const botChanges: unknown[] = [];
  const nodes = await Promise.all([startMachine({}), startMachine({})]);
  const hub = createHub(port, port + 2, nodes.map((node, index) => ({ name: ["studio", "server"][index], address: node.address })), ".next-hub-conversations-e2e", "hub");
  try {
    for (const [index, node] of nodes.entries()) {
      const list = chats[["studio", "server"][index]], roots = [...new Set(list.map(({ cwd }) => cwd))].filter((root) => root !== LEAD);
      const sessions = list.map((chat) => ({ ...chat, path: `${chat.cwd}/${chat.id}.jsonl`, messageCount: 2, firstMessage: chat.name, created: chat.modified }));
      const route = (path: string, body: unknown) => node.route(path, (_, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      });
      node.setSummary({ projects: roots.map((root) => project(root, root.slice(1), root === "/docs" ? { state: "approval", approval: 1 } : {})),
        ...(!index && { bots: [{ projectRoot: LEAD, label: "Lead", avatar: { text: "L", color: "#c2410c" }, state: "working", text: "1 running · 1 to merge" }] }) });
      for (const path of ["/api/agent/running/events", ...sessions.map(({ id }) => `/api/agent/${id}/events`)]) node.route(path, (_, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": connected\n\n");
      });
      route("/api/project-groups", { groups: index ? [] : [{ id: "web", name: "Website", projectRoots: ["/shop", "/docs"], createdAt: 1, updatedAt: 1, revision: 1 }] });
      route("/api/favorites", { favorites: [] });
      if (!index) node.route("/api/bots", (request, res) => {
        let body = "";
        request.on("data", (chunk) => { body += chunk; }).on("end", () => {
          if (request.method === "PATCH") botChanges.push(JSON.parse(body));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ bots: botList }));
        });
      });
      const botList = index ? [] : [{ id: "lead-0a1b2c", name: "Lead", workspace: LEAD, description: "", paused: false, handle: "lead", avatar: { text: "L", color: "#c2410c" }, agent: { engine: "pi", model: null, effort: "" }, notify: { waiting: true, done: true }, workers: [], grants: [], works: [], memories: [], schedules: [], limits: {} }];
      route("/api/bots/chats", { chats: [{ engine: "pi", id: "lead-1", title: "Talk to Lead", updatedAt: minutesAgo(3), state: "idle" }] });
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
      ] }, ...(index ? [] : [{ type: "bots", botTasks: [botTask("completed", "Update the changelog", 50), botTask("working", "Fix the login timeout", 12)] }])] });
    }
    await hub.start();
    await hub.signIn(page.request);
    await page.goto(`${hub.url}/hub`);

    const nav = page.getByRole("navigation", { name: "Mobile navigation" }), button = (label: string) => nav.getByRole("button", { name: label });
    const home = page.getByRole("region", { name: "Home", exact: true }), answer = (name: string) => page.getByText(`Answer for ${name}`, { exact: true });
    await expect(nav.getByRole("button")).toHaveCount(4, { timeout: 60_000 });
    await expect(nav.getByLabel("1 waiting for you")).toBeVisible();
    await button("Home").tap();
    const rail = home.getByRole("navigation", { name: "Home sections" }), tab = (name: string) => rail.getByRole("button", { name: new RegExp(`^${name}`) });
    await expect(home.getByRole("heading", { level: 1 })).toHaveText(/Home\s*1 needs you/);
    await expect(button("Home")).toHaveAttribute("aria-pressed", "true");
    await expect(rail.getByRole("button")).toHaveText(["1Home", "1Projects", "LLead", "", ""]);
    await expect(tab("Projects")).toHaveAccessibleName("Projects. 1 waiting");
    const waiting = home.getByRole("region", { name: "Waiting for you" }).locator(".hub-home-chat");
    await expect(waiting).toHaveCount(1);
    await expect(waiting).toContainText("Write the guide");
    // The user's chats of all machines by time: none of a Bot, none from outside, and what waits only on top.
    const recent = home.getByRole("region", { name: "Recent chats" });
    await expect(recent.locator(".hub-home-chat .hub-home-title > span")).toHaveText(["Slow query", "Refund button", "Checkout copy", "Cart icons", "Old idea"]);
    await expect(recent.getByRole("button", { name: "All sessions" })).toBeVisible();
    expect(await home.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await expect.poll(async () => { const box = (await home.boundingBox())!; return box.y + box.height; }).toBeLessThanOrEqual((await nav.boundingBox())!.y + 1);
    await page.screenshot({ path: info.outputPath("home.png"), animations: "disabled" });

    // A Bot is out on the left like a person: its page shows what it does, what runs first, and the chats with it.
    const lead = rail.getByRole("button", { name: /Lead\. 1 running/ });
    await lead.tap();
    await expect(home.getByRole("heading", { level: 1 })).toHaveText(/Lead.*1 running · 1 to merge/);
    await expect(home.locator(".hub-home-body .hub-home-chat")).toHaveText([/Back to the last chat with Lead/, /Fix the login timeout.*Running/, /Update the changelog.*To review/, /Talk to Lead/]);
    await page.screenshot({ path: info.outputPath("bot.png"), animations: "disabled" });
    await home.getByRole("button", { name: "Back to the last chat with Lead" }).tap();
    await expect(home).toHaveCount(0);
    await expect(answer("Talk to Lead")).toBeVisible({ timeout: 30_000 });
    await button("Home").tap();
    await expect(lead).toHaveAttribute("aria-pressed", "true");
    // Held, it can be archived like a chat; then it waits in the archive.
    const hold = async (target: typeof lead) => {
      const box = (await target.boundingBox())!, touch = await page.context().newCDPSession(page);
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + 20 }] });
      await expect(page.getByRole("dialog", { name: "Lead actions" })).toBeVisible();
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await touch.detach();
    };
    await hold(lead);
    await page.getByRole("dialog", { name: "Lead actions" }).getByRole("button", { name: "Archive" }).tap();
    await expect(lead).toHaveCount(0);
    await expect.poll(() => botChanges).toEqual([{ action: "update", id: "lead-0a1b2c", bot: { archived: true } }]);
    await tab("Archived").tap();
    await expect(home.getByRole("list", { name: "Archived Bots" }).getByRole("button", { name: /Lead\./ })).toBeVisible();
    await page.screenshot({ path: info.outputPath("archive.png"), animations: "disabled" });
    await hold(home.getByRole("list", { name: "Archived Bots" }).getByRole("button", { name: /Lead\./ }));
    await page.getByRole("dialog", { name: "Lead actions" }).getByRole("button", { name: "Move out of the archive" }).tap();
    await expect(rail.getByRole("button", { name: /Lead\. 1 running/ })).toBeVisible();
    await expect(tab("Archived")).toHaveCount(0);
    expect(botChanges.at(-1)).toEqual({ action: "update", id: "lead-0a1b2c", bot: { archived: false } });

    // Projects stay where the user put them, in their groups, whatever happened last.
    await tab("Projects").tap();
    const group = (name: string) => home.getByRole("group", { name });
    await expect(group("Website").locator(".hub-home-row strong")).toHaveText(["shop", "docs"]);
    await expect(group("Ungrouped").locator(".hub-home-row strong")).toHaveText(["tools", "api"]);
    await expect(group("Not used for a week").locator(".hub-home-row")).toHaveCount(0);
    await group("Website").getByRole("button", { name: "Website" }).tap();
    await expect(group("Website")).toHaveText(/Website\s*2\s*1 waiting/);
    await group("Website").getByRole("button", { name: "Website" }).tap();
    await group("Not used for a week").getByRole("button", { name: "Not used for a week" }).tap();
    await expect(group("Not used for a week").locator(".hub-home-row strong")).toHaveText(["attic"]);
    // A project unfolds its own chats, read from its machine.
    await home.getByRole("button", { name: "studio · shop" }).tap();
    await expect(home.locator(".hub-home-inside button")).toHaveText([/Back to where you were/, /Refund button/, /Checkout copy/, /Cart icons/, /New chat/]);
    await page.screenshot({ path: info.outputPath("projects.png"), animations: "disabled" });
    // Search finds a project, a Bot or a chat wherever it is.
    await home.getByRole("searchbox").fill("slow");
    await expect(home.locator(".hub-home-body .hub-home-chat .hub-home-title > span")).toHaveText(["Slow query"]);
    await home.getByRole("searchbox").fill("");
    // A new chat in a project of the other machine.
    await home.getByRole("button", { name: "server · api" }).tap();
    await home.locator(".hub-home-item", { has: page.getByRole("button", { name: "server · api" }) }).getByRole("button", { name: "New chat" }).tap();
    await expect(home).toHaveCount(0);
    await expect(page.locator(".project-mobile-trigger")).toHaveAttribute("title", "server · api", { timeout: 30_000 });
    await expect(page.getByText(/^Answer for/)).toHaveCount(0);
    await button("Home").tap();
    await tab("Home").tap();

    // One tap to a chat, on whichever machine.
    await recent.getByRole("button", { name: "Refund button" }).tap();
    await expect(home).toHaveCount(0);
    await expect(answer("Refund button")).toBeVisible({ timeout: 30_000 });
    await button("Home").tap();
    await recent.getByRole("button", { name: "Slow query" }).tap();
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
    await tab("Projects").tap();
    await home.getByRole("button", { name: "studio · shop" }).scrollIntoViewIfNeeded();
    const shop = (await home.getByRole("button", { name: "studio · shop" }).boundingBox())!, client = await page.context().newCDPSession(page);
    await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: shop.x + 40, y: shop.y + 20 }] });
    const sheet = page.getByRole("dialog", { name: "shop actions" });
    await expect(sheet).toBeVisible();
    await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.screenshot({ path: info.outputPath("sheet.png"), animations: "disabled" });
    await sheet.getByRole("button", { name: "Add to favorites" }).tap();
    await expect(group("Favorites").locator(".hub-home-row strong")).toHaveText(["shop"]);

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
