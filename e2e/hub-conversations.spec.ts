import { createQueue } from "@/server/follow-up-queue.cjs";
import { expect, test } from "./support/test";
import { createHub, project, startMachine } from "./support/hub";

test("Hub combines machines, searches message text, opens tasks and reads saved copies when a node goes offline", async ({ page, browser }, info) => {
  test.setTimeout(150000);
  const port = Number(process.env.PI_WEB_E2E_PORT ?? "30142") + 390;
  const nodes = await Promise.all([startMachine({}), startMachine({})]);
  const hub = createHub(port, port + 2, nodes.map((m, i) => ({ name: "node" + i, address: m.address })), ".next-hub-conversations-e2e", "hub");
  const queue = createQueue({ dir: info.outputPath("node-queue"), state: () => "busy", send: async () => {} });
  nodes[1].route("/api/follow-ups", queue.handle);
  try {
    for (const [i, node] of nodes.entries()) {
      const session = { id: "same-id", cwd: "/game-hall", name: "Title " + i, path: "/game-hall/chat.jsonl", messageCount: 2, firstMessage: "Task", created: "2026-01-01", modified: "2026-01-01" };
      node.setSummary({ projects: [project("/game-hall", "game-hall", { state: "working", working: 1 })] });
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
      route("/api/projects", { id: "catalog", revision: 1, projects: [{ projectRoot: "/game-hall", label: "game-hall" }] });
      route("/api/sessions/same-id", { sessionId: session.id, info: session, filePath: session.path, tree: [], leafId: "tip",
        context: { messages: [{ role: "user", content: "Question " + i, timestamp: 1 },
          { role: "assistant", content: [{type: "text", text: "Live answer " + i + "\n\n![Local output](./sample.png)\n\nReport: `summary.md`"}], timestamp: 2, stopReason: "stop" }],
          entryIds: ["user", "tip"], model: { provider: "test", modelId: "test" }, thinkingLevel: "medium" } });
      route("/api/sessions/same-id/state", { running: false });
      route("/api/agent/same-id", { success: true, data: [] });
      route("/api/models", { modelList: [], models: {} });
      route("/api/cwd/validate", { success: true, cwd: "/game-hall" });
      route("/api/sessions", { sessions: [session], runningSessionIds: ["same-id"] });
      for (const kind of ["codex", "claude"]) route("/api/" + kind + "/sessions", { sessions: [] });
      route("/api/git/status", { branch: "main", files: 3, additions: 12, deletions: 5 });
      route("/api/home", { resources: { cores: 8, load: 1, total: 8589934592, free: 4294967296, rss: 104857600 }, home: "/game-hall", version: "1.2.3", changed: i ? ["server/example.cjs"] : [], apiVersion: 2, capabilities: { btw: true, sessionRevision: i === 0, codexSync: i === 1 } });
      const totals = { sessions:1,activeMs:60000,cost:0,tokens:{input:20,output:10,cacheRead:0,cacheWrite:0} };
      route("/api/usage",{since:Date.now()-86400000,totals,providers:{pi:totals,claude:{...totals,tokens:{input:0,output:0,cacheRead:0,cacheWrite:0}},codex:{...totals,tokens:{input:0,output:0,cacheRead:0,cacheWrite:0}}},
        hours:[{hour:Date.now(),tokens:30,activeMs:60000,cost:0}],
        codexQuota:i?[{window:"primary",minutes:300,remaining:74,at:Date.now(),resetsAt:Date.now()+3600000}]:[]});
      route("/api/agent/running", { piProgress: {"same-id":{stopToken:"live-turn",startedAt:Date.now(),updatedAt:Date.now()}}, messages: [{ type: "running", runningSessionIds: ["same-id"] },
        { type: "notifications", notifications: ["completed", "failed"].map((event, index) => ({
          kind: "pi", event, id: "outcome-" + index, targetId: "same-id", cwd: session.cwd, title: "Build " + i,
          createdAt: Date.now() - (2 + index) * 86400000, elapsedMs: 65000, editFiles: ["example.ts"],
        })) }] });
      route("/api/message-search", { results: [{ ...session, title: session.name, projectRoot: "/game-hall", lastActive: 123, provider: "pi", snippet: "matched text " + i, matches: 1 }] });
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
    const readPosition = (machineId: string, edit: Record<string, string> = {}) =>
      hub.api<{value: string}>(page.request, "POST", "reading", { machineId, key: "pi:same-id", ...edit });
    await readPosition("node1", { base: "", value: "user" });
    const pushCalls: string[] = [];
    let mockTone = "";
    let replyCard = false;
    const played = () => page.evaluate(() => (window as Window & { tones?: number[] }).tones ?? []);
    const views: (string | null)[] = [];
    let preferences = { preview: false, sound: true, quiet: null, muted: [] };
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Macintosh) Chrome/159.0.0.0" });
      const tones: number[] = [];
      Object.assign(window, { tones });
      const start = OscillatorNode.prototype.start;
      OscillatorNode.prototype.start = function (time) {
        tones.push(this.frequency.value);
        start.call(this, time);
      };
      Object.defineProperty(Notification, "permission", { value: "granted" });
      const subscription = { endpoint: "https://fcm.googleapis.com/fcm/send/mock", options: { applicationServerKey: new Uint8Array([1, 2, 3]).buffer } };
      const worker = { pushManager: { getSubscription: async () => subscription }, active: {},
        showNotification: async () => {}, getNotifications: async () => [{ timestamp: Date.now() }] };
      Object.defineProperties(navigator.serviceWorker, { getRegistration: { value: async () => worker }, ready: { value: Promise.resolve(worker) } });
    });
    let failStatus = false;
    await page.route(/\/api\/push(?:\/\w+)?$/, async route => {
      const path = new URL(route.request().url()).pathname;
      const body = route.request().postDataJSON();
      if (path === "/api/push/notices") {
        if (replyCard && body.tones) return route.fulfill({json:{tones:[],notices:[{
          id:"test-reply",event:"approval",machine:"node1",detail:"Reply needed",at:Date.now(),
          request:{machineId:"node1",kind:"pi",id:"reply",replyId:"card-id",cwd:"/game-hall",title:"Reply test"},
        }]}});
        if (mockTone && body.tones && body.target === viewed) {
          return route.fulfill({ json: { notices: [], tones: [{ id: mockTone, event: mockTone }] } });
        }
        return route.continue();
      }
      pushCalls.push(path);
      if (path === "/api/push/test") {
        expect(body.testId).toBeTruthy();
        await page.evaluate(testId => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", {
          origin: location.origin, data: { type: "hub:test-receipt", testId, shown: true },
        })), body.testId);
      }
      if (path === "/api/push/devices") return route.fulfill({json:[{name:"Test phone",events:["approval"],state:"failed",reason:410}]});
      if (path === "/api/push/history") return route.fulfill({ json: [{ id: "id", at: Date.now(), machine: "node0", state: "failed", reason: 410 }] });
      if (path === "/api/push" && failStatus) return route.fulfill({ status:503 });
      if (path === "/api/push") return route.fulfill({ json: { publicKey: "AQID", subscribed: true, events: ["completed", "approval"] } });
      if (path === "/api/push/view") views.push(body.target);
      if (path === "/api/push/preferences") {
        preferences = body.preferences ?? preferences;
        return route.fulfill({ json: preferences });
      }
      return route.fulfill({ status: 204 });
    });
    await page.goto(hub.url + "/hub");
    await page.getByLabel("Projects and sessions").click();
    const panel = page.getByRole("dialog", { name: "Projects and machines" });
    const button = (name: string) => panel.getByRole("button", { name, exact: true });
    const checkTabStability = async (width: number, height: number) => {
      await page.setViewportSize({ width, height });
      const header = panel.locator(".hub-switcher-header");
      const top = () => header.evaluate(el => el.getBoundingClientRect().top);
      const positions = [await top()];
      for (const name of ["Recent sessions", "Inbox", "Saved", "Projects"]) {
        await button(name).click();
        positions.push(await top());
        if (name === "Recent sessions" || name === "Inbox") {
          await expect(panel.locator(".hub-conversation-row")).toHaveCount(2, { timeout: 15000 });
          positions.push(await top());
        }
      }
      expect(Math.max(...positions) - Math.min(...positions), JSON.stringify(positions)).toBeLessThanOrEqual(1);
    };
    await checkTabStability(2160, 1359);
    await button("Close").click();
    await page.setViewportSize({ width: 390, height: 812 });
    await page.getByRole("button", { name: "Switch project", exact: true }).click({ timeout: 10000 });
    await page.getByRole("button", { name: "Machines and more" }).click();
    await checkTabStability(390, 812);
    await button("Close").click();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByLabel("Projects and sessions").click();
    await button("Manage machines…").click();
    const manage = page.getByRole("dialog", { name: "Machines" });
    await expect(manage.getByLabel("node1 status")).toContainText("Restart needed");
    await expect(manage.getByLabel("node0 status")).toContainText("No restart needed");
    await expect(manage.getByLabel("node0 status")).toContainText("Agent v1.0.0");
    await expect(manage.getByLabel("node0 status")).toContainText("Server v1.2.3");
    await expect(manage.getByLabel("node0 status")).toContainText("Different version");
    const position=async (machineId:string,client:string)=>page.evaluate(async ({machineId,client})=>{
      const r=await fetch("/api/hub/positions",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({machineId,key:"pi:sample",client:client.repeat(36),cursor:"tip",details:true})});
      return (await r.json()).peers.length;
    },{machineId,client});
    expect(await position("node0","a")).toBe(0);
    expect(await position("node1","a")).toBe(0);
    expect(await position("node0","b")).toBe(1);
    await expect(manage.getByLabel("node0 status")).toContainText("Supported");
    await expect(manage.getByLabel("node0 status")).toContainText("4.0 / 8.0 GiB");
    await expect(manage.getByLabel("node0 status")).toContainText("0/4096 records");
    await expect(manage.getByLabel("node1 status")).toContainText("Pi syncLegacy mode");
    await expect(manage.getByLabel("node1 status")).toContainText("Codex syncSupported");
    await expect(manage.getByLabel("node1 status")).toContainText("Claude syncNot reported");
    await expect(manage.getByRole("switch", { name: "Notify this device" })).toHaveCount(0);
    await manage.getByRole("button", { name: "Done" }).click();
    await page.getByLabel("Projects and sessions").click();
    await button("Inbox").click();
    await expect(panel.getByRole("list", { name: "Tasks" }).locator(".hub-conversation-row")).toHaveCount(2, { timeout: 30000 });
    await expect(page.locator("iframe")).toHaveCount(0);
    await expect(page.locator(".hub-workspace")).toHaveAttribute("data-machine", "node0");
    const machines = panel.getByRole("combobox", { name: "Filter tasks by machine" });
    await expect(panel.getByRole("heading", { name: "In progress · 2" })).toBeVisible();
    await machines.selectOption({ label: "node1" });
    await expect(panel.locator(".hub-conversation-row")).toHaveCount(1);
    await expect(panel.getByText("Title 1")).toBeVisible();
    const title = panel.getByText("Title 1", { exact:true });
    await title.click({button:"right"});
    await panel.getByText("Mark unread", {exact:true}).click();
    await expect(panel.locator(".hub-conversation-row")).toContainText("Unread");
    await title.dispatchEvent("pointerdown",{pointerType:"touch",isPrimary:true,pointerId:4});
    await expect(panel.getByText("Mark read", {exact:true})).toBeVisible();
    await title.dispatchEvent("pointerup",{pointerType:"touch",isPrimary:true,pointerId:4});
    await panel.getByText("Mark read", {exact:true}).click();
    await expect(panel.locator(".hub-conversation-row")).not.toContainText("Unread");
    await panel.getByRole("button", { name: "Pin task Title 1" }).click();
    await machines.selectOption("");
    await expect(panel.locator(".hub-conversation-row").first()).toContainText("Title 1");
    await panel.getByRole("button", { name: "Unpin task Title 1" }).click();
    const reviewTasks = "**/api/hub/nodes/node1/api/agent/running?tasks=1";
    const decisions: unknown[] = [];
    const piCatalog = "**/api/hub/nodes/node1/api/sessions";
    await page.route(piCatalog, route => route.fulfill({ json: { sessions: [
      { id: "reply", name: "Pi review", cwd: "/game-hall" },
      { id: "archived", name: "Archived chat", cwd: "/game-hall", archived: true },
    ] } }));
    await page.route(reviewTasks, route => route.fulfill({ json: { inboxReplies: true, messages: [
      { type: "codex_runtimes", runtimes: [{ threadId: "cmd", state: "approval", cwd: "/game-hall", progress: { title: "Command review", startedAt: Date.now(), updatedAt: Date.now() } }] },
      { type: "claude_runtimes", runtimes: [{ sessionId: "ask", state: "approval", cwd: "/game-hall", title: "Question review" }] },
      { type: "notifications", notifications: [
        { id: "removed", kind: "pi", targetId: "removed", cwd: "/game-hall", title: "Deleted chat", event: "failed", createdAt: Date.now() },
        { id: "hidden", kind: "pi", targetId: "archived", cwd: "/game-hall", title: "Archived chat", event: "completed", replyPending: true, createdAt: Date.now() },
        { id: "notice", kind: "pi", targetId: "reply", cwd: "/game-hall", title: "Pi review", replyPending: true, event: "completed", createdAt: Date.now() }] },
    ] } }));
    await page.route("**/api/hub/nodes/node1/api/codex/chat/cmd/sync?*", route => route.fulfill({ json: {
      runtimeId: "first", requests: [{ id: "1", method: "item/commandExecution/requestApproval", params: { command: "sudo ls" } }],
    } }));
    await page.route("**/api/hub/nodes/node1/api/claude/chat/ask/sync?*", route => route.fulfill({ json: {
      runtimeId: "second", requests: [{ request_id: "q", request: { tool_name: "AskUserQuestion", input: { questions: [{ header: "Choice", question: "Which?" }] } } }],
    } }));
    for (const path of ["codex/chat/cmd/approve", "claude/chat/ask/respond", "agent/reply"]) {
      await page.route("**/api/hub/nodes/node1/api/" + path, route => {
        decisions.push(route.request().postDataJSON());
        return route.fulfill({ status: path.endsWith("/approve") ? 409 : 204 });
      });
    }
    await button("Refresh results").click();
    const task = (title: string) => panel.locator(".hub-conversation-row").filter({ hasText: title });
    await expect(task("Command review")).toBeVisible();
    await expect(task("Deleted chat")).toHaveCount(0);
    await expect(task("Archived chat")).toHaveCount(0);
    await task("Command review").getByText("Review request").click();
    await expect(panel.getByText("Elevated privileges or permission changes")).toBeVisible();
    await panel.locator(".hub-inbox-action").screenshot({ path: info.outputPath("approval.png") });
    await button("Deny").click();
    await expect(panel.getByText(/Request changed or expired/)).toBeVisible();
    await expect(button("Deny")).toBeDisabled();
    await task("Question review").getByText("Review request").click();
    await panel.getByRole("textbox", { name: "Choice" }).fill("Option B");
    await button("Submit").click();
    await expect(panel.getByText("Response sent")).toBeVisible();
    await task("Pi review").locator("button").first().click({button:"right"});
    await expect(task("Pi review").getByText("Copy details")).toBeVisible();
    await expect(task("Pi review").getByText("Stop turn")).toHaveCount(0);
    await task("Pi review").getByText("Reply", { exact: true }).click();
    await panel.getByLabel("Reply to question").fill("Continue");
    await button("Send reply").click();
    await expect.poll(() => decisions.length).toBe(3);
    expect(decisions).toMatchObject([
      { runtimeId: "first", requestId: "1", decision: "decline" },
      { runtimeId: "second", requestId: "q", updatedInput: { answers: { "Which?": "Option B" } } },
      { type: "prompt", message: "Continue", replyToNotice: "notice" },
    ]);
    await page.unroute(reviewTasks);
    await page.unroute(piCatalog);
    await button("Refresh results").click();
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
    await panel.getByLabel("Search scope").selectOption("node1");
    await expect(panel.getByText("matched text 0")).toHaveCount(0);
    await expect(panel.getByText("matched text 1")).toBeVisible();
    await panel.getByLabel("Search scope").selectOption("");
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
    await button("Inbox").click();
    await panel.getByText("Title 1", { exact: true }).click();
    await expect(page.locator(".hub-workspace")).toHaveAttribute("data-machine", "node1", { timeout: 20000 });
    await expect(page.getByText("Live answer 1", { exact: true })).toBeVisible({ timeout: 15000 });
    const rail = page.locator(".project-rail:visible");
    const nodeRow = rail.locator('[data-rail-machine="node0"]');
    await expect(rail.locator(".machine-mark")).toHaveCount(0);
    await expect(nodeRow.locator('[data-project-state="working"]')).toHaveAttribute("title", "Running");
    nodes[0].setSummary({ projects: [project("/game-hall", "game-hall", { state: "approval", approval: 2 })] });
    await expect(nodeRow.locator('[data-project-state="approval"]')).toHaveAttribute("title", "2 Waiting");
    await page.setViewportSize({ width: 2160, height: 1359 });
    const checkProjectRow = async () => {
      const copy = nodeRow.locator(".project-rail-copy");
      await expect(copy.locator("[data-project-state]")).toHaveText("2");
      const layout = await copy.evaluate(el => {
        const name = el.querySelector("strong")!;
        const machine = el.firstElementChild!;
        const original = name.textContent;
        const titleFits = name.scrollWidth <= name.clientWidth;
        name.textContent = "very-long-project-name-with-many-characters";
        const centers = Array.from(el.children, child => {
          const rect = child.getBoundingClientRect();
          return rect.y + rect.height / 2;
        });
        const result = { aligned: Math.max(...centers) - Math.min(...centers) < 1,
          fits: titleFits && el.scrollWidth <= el.clientWidth && machine.scrollWidth <= machine.clientWidth, clipped: name.scrollWidth > name.clientWidth };
        name.textContent = original;
        return result;
      });
      expect(layout).toEqual({ aligned: true, fits: true, clipped: true });
    };
    await checkProjectRow();
    await rail.screenshot({ path: info.outputPath("project-status.png") });
    await rail.getByTitle("Collapse project bar").click();
    await expect(nodeRow.locator('[data-project-state="approval"] svg')).toBeVisible();
    await expect(nodeRow.getByText("node0", { exact: true })).toBeVisible();
    await rail.getByTitle("Expand project bar").click();
    await page.setViewportSize({ width: 390, height: 812 });
    await page.getByRole("button", { name: "Switch project", exact: true }).click({ timeout: 5000 });
    await page.getByRole("button", { name: "Machines and more" }).click();
    await button("Manage projects").click({ timeout: 5000 });
    await expect(nodeRow.locator('[data-project-state="approval"]')).toHaveAttribute("title", "2 Waiting");
    await checkProjectRow();
    await rail.screenshot({ path: info.outputPath("project-status-phone.png") });
    await rail.getByText("Done", { exact: true }).click();
    await page.setViewportSize({ width: 1280, height: 800 });
    nodes[0].setSummary({ projects: [project("/game-hall", "game-hall", { state: "working", working: 1 })] });
    const viewed = JSON.stringify(["node1", "pi", "same-id"]);
    await expect.poll(() => views).toContain(viewed);
    const replay = async (event: string) => {
      mockTone = event;
      const done = page.waitForResponse(res => res.url().endsWith("/api/push/notices") && res.request().postDataJSON()?.target === viewed);
      await page.evaluate(() => window.dispatchEvent(new Event("hub:notices-changed")));
      await done;
    };
    replyCard=true;
    await page.evaluate(()=>window.dispatchEvent(new Event("hub:notices-changed")));
    const card=page.locator(".hub-notices");
    await card.getByRole("button",{name:"Reply",exact:true}).click({timeout:8000});
    await card.getByLabel("Reply to question").fill("From card");
    replyCard=false;
    await card.getByText("Send reply").click();
    await expect.poll(()=>decisions.at(-1)).toMatchObject({type:"prompt",message:"From card",replyToNotice:"card-id"});
    await expect(card).toHaveCount(0);
    await replay("completed");
    await expect.poll(played).toEqual([523, 659]);
    await replay("completed");
    await replay("failed");
    await expect.poll(played).toEqual([523, 659, 420, 260]);
    mockTone = "";
    views.length = 0;
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    await expect.poll(() => views).toContain(null);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await expect.poll(() => views).toContain(viewed);
    await expect(page.getByAltText("Local output")).toHaveAttribute("src", /^\/api\/hub\/nodes\/node1\/api\/files\//);
    await expect(page.locator('[data-new-messages]')).toContainText("Live answer 1");
    await expect.poll(async () => (await readPosition("node1")).value).toBe("tip");
    expect((await readPosition("node0")).value).toBe("");
    await page.locator(".project-rail:visible").getByTitle("Settings", { exact: true }).click({ timeout: 15000 });
    const settings = page.getByRole("dialog", { name: "Settings", exact: true });
    failStatus = true;
    await settings.getByRole("button", { name: "Notifications", exact: true }).click({ timeout: 10000 });
    await expect(settings.getByText(/Could not verify this browser/)).toBeVisible();
    failStatus = false;
    await settings.getByRole("region", { name: "System notifications" }).getByRole("button", { name:"Retry", exact:true }).click();
    await expect(settings.getByRole("switch", { name: "Notify this device" })).toBeChecked();
    await expect(settings.getByLabel("Quiet hours")).toBeVisible();
    await settings.getByText("Device check · Hub notifications").click();
    await expect(settings.getByText("Test phone")).toBeVisible();
    await settings.getByText("Device check · Hub notifications").click();
    if (process.env.PI_WEB_TEST_LOCAL_VOICES) {
      const voices = await page.request.get(hub.url + "/api/hub/voice-packs");
      expect(voices.ok()).toBeTruthy();
      const packs = await voices.json();
      expect(packs.length).toBe(6);
      const input = settings.getByLabel("Voice for Replies and approvals");
      const done = settings.getByLabel("Voice for Completed tasks");
      await input.selectOption("project:peon");
      const fixed = await done.locator('option[value^="project:knight:"]').first().getAttribute("value");
      await done.selectOption(fixed!);
      const star=settings.getByLabel("Favorite phrase for Completed tasks");
      await star.click();
      await expect(star).toHaveAttribute("aria-pressed","true");
      const scope=settings.getByLabel("Voice scope");
      await scope.selectOption("m:node0");
      await expect(done).toHaveValue("");
      await done.selectOption("project:peon");
      await scope.selectOption("");
      await expect(done).toHaveValue(fixed!);
      await page.evaluate(() => {
        const start = AudioBufferSourceNode.prototype.start;
        Object.assign(window, { clips: [] });
        AudioBufferSourceNode.prototype.start = function() {
          (window as Window & { clips?: number[] }).clips?.push(this.buffer!.duration);
          start.call(this);
        };
      });
      for (const label of ["Replies and approvals","Completed tasks"]) {
        await settings.getByRole("button", { name:"Preview " + label }).click();
      }
      await expect.poll(() => page.evaluate(() => (window as Window & { clips?: number[] }).clips?.length)).toBe(2);
      await expect(input).toHaveValue("project:peon");
      await input.selectOption("");
      await done.selectOption("");
    }
    await settings.getByRole("button", { name:"Preview Replies and approvals" }).click();
    await expect.poll(played).toEqual([523, 659, 420, 260, 720, 960, 720]);
    await settings.getByRole("slider", { name:/Volume/ }).press("ArrowLeft");
    await expect(settings.locator(".hub-tones")).toContainText("55%");
    await settings.locator(".hub-tones").getByRole("checkbox", { name:"Stalled tasks" }).uncheck();
    await settings.getByLabel("In-app notifications").selectOption("manual");
    await settings.getByLabel("Keep system notifications visible").selectOption("all");
    await settings.getByLabel("Quiet hours").check();
    await settings.getByLabel("Remind me after").check();
    await settings.getByLabel("Show project, task and summary").check();
    await settings.getByLabel("Allow system sound").uncheck();
    await settings.getByText("Other system sounds").click();
    await settings.locator(".hub-push-options").getByLabel("Failures", { exact:true }).uncheck();
    await settings.getByText("Other system sounds").click();
    await settings.getByText("Muted projects (0)").click();
    await settings.getByRole("checkbox", { name: "node1 · game-hall" }).check();
    await settings.getByText("Test locally").click();
    await expect(settings.getByRole("status")).toContainText("Browser accepted the local test");
    await expect(settings.getByRole("status")).toContainText("Played a Hub tone");
    await expect.poll(played).toEqual([523, 659, 420, 260, 720, 960, 720, 523, 659]);
    await page.evaluate(() => {
      for (let i = 0; i < 2; i++) navigator.serviceWorker.dispatchEvent(new MessageEvent("message", {
        origin: location.origin, data: { type: "hub:system-tone", id: "same", at: Date.now() },
      }));
    });
    await expect.poll(played).toEqual([523, 659, 420, 260, 720, 960, 720, 523, 659, 523, 659]);
    expect(pushCalls).not.toContain("/api/push/test");
    await settings.getByText("Save preferences").click();
    await expect(settings.getByText("Saved on this device.")).toBeVisible();
    expect(preferences).toMatchObject({ persistence: "all", reminders: true, preview: true, sound: false, silentEvents: ["failed"], quiet: { start: "22:00", end: "08:00" } });
    expect(preferences.muted).toHaveLength(1);
    await settings.getByText("Send test notification").click();
    await expect(settings.getByText(/Test notification received by this browser/)).toBeVisible();
    await expect(settings.getByRole("status")).toContainText("Test sound is disabled");
    expect(pushCalls.filter(path => path === "/api/push/test")).toHaveLength(1);
    await settings.getByText("Delivery history").click();
    await expect(settings.getByText(/Subscription expired/)).toBeVisible();
    await settings.screenshot({ path: info.outputPath("notification-settings.png") });
    await page.setViewportSize({ width: 390, height: 812 });
    await expect(settings.getByRole("switch", { name: "Notify this device" })).toBeVisible();
    await settings.getByText("Send test notification").scrollIntoViewIfNeeded();
    expect(await settings.locator("main").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await settings.screenshot({ path: info.outputPath("notification-phone.png") });
    await settings.locator(".hub-tones").scrollIntoViewIfNeeded();
    await settings.screenshot({ path: info.outputPath("sound-phone.png") });
    await settings.getByRole("button", { name: "Close settings" }).click();
    await replay("stalled");
    await replay("approval");
    await expect.poll(played).toEqual([523, 659, 420, 260, 720, 960, 720, 523, 659, 523, 659, 720, 960, 720]);
    mockTone = "";
    await page.setViewportSize({ width: 1280, height: 800 });
    const input = page.getByPlaceholder(/Message… Type|Add to this turn/);
    const draft = async (edit: Record<string,string> = {}) => {
      const response = await page.request.post(hub.url + "/api/hub/drafts", {
        headers: { origin: hub.url }, data: { machineId: "node1", key: "same-id", ...edit },
      });
      expect(response.ok()).toBe(true);
      return response.json();
    };
    await page.getByRole("button",{name:"Add to chat",exact:true}).click();
    await page.getByText("Hand off to agent",{exact:true}).click();
    const transfer=page.getByRole("dialog",{name:"Hand off to agent"});
    await transfer.getByLabel("Handoff destination").selectOption({label:"node0 · game-hall"});
    await transfer.getByLabel("Handoff summary").fill("Verify handoff");
    await expect(transfer.getByText("Send handoff")).toBeEnabled();
    await expect(transfer.locator("pre")).toContainText("Verify handoff");
    let releaseHandoff!:()=>void;
    const delayed=new Promise<void>(resolve=>{releaseHandoff=resolve;});
    const handoffPath="**/api/hub/nodes/node0/api/codex/chat";
    await page.route(handoffPath,async route=>{
      await delayed;
      await route.fulfill({json:{threadId:"delayed-handoff"}});
    });
    const sent=page.waitForRequest(handoffPath);
    page.once("dialog",d=>d.accept());
    await transfer.getByText("Send handoff").click();
    await sent;
    await transfer.getByRole("button",{name:"Close",exact:true}).click();
    releaseHandoff();
    await expect(page.getByText(/Handoff started/)).toBeVisible();
    await expect(page.locator(".hub-workspace")).toHaveAttribute("data-machine","node1");
    await page.getByLabel("Dismiss handoff").click();
    await page.unroute(handoffPath);
    await input.fill("Draft for node 1 only");
    await expect.poll(async () => (await draft()).value).toBe("Draft for node 1 only");
    // A second signed-in browser has no access to the first device's IndexedDB.
    const other = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    try {
      await hub.signIn(other.request);
      const phone = await other.newPage();
      const read = phone.waitForResponse(response => response.url().endsWith("/api/hub/reading") && response.ok());
      const token = "12345678-0000-1111-2222-333333333333";
      await phone.route("**/api/hub/alert/" + token, route => route.fulfill({ json: {
        machineId: "node1", kind: "pi", id: "same-id", cwd: "/game-hall", projectRoot: "/game-hall", title: "Title 1", updatedAt: Date.now(),
      } }));
      await phone.goto(hub.url + "/hub#alert=" + token);
      await expect(phone.locator(".hub-workspace")).toHaveAttribute("data-machine", "node1", { timeout: 15000 });
      const otherInput = phone.getByPlaceholder(/Message… Type|Add to this turn/);
      await expect(otherInput).toHaveValue("Draft for node 1 only", { timeout: 15000 });
      expect((await (await read).json()).value).toBe("tip");
      const peer=phone.getByRole("group",{name:"Session sync"});
      await peer.getByRole("button",{name:"Sync details"}).click();
      await expect(peer).toContainText("Same position",{timeout:12000});
      await phone.keyboard.press("Escape");
      await expect(phone.locator("[data-new-messages]")).toHaveCount(0);
      // An already mounted tab must reconcile the boundary on resume, without scrolling.
      const resumed = page.waitForResponse(response => response.url().endsWith("/api/hub/reading") && response.ok() &&
        response.request().postDataJSON().value === undefined);
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await resumed;
      await expect(page.locator("[data-new-messages]")).toHaveCount(0);
      await phone.setViewportSize({ width: 390, height: 812 });
      // Two browser contexts, one Hub preference. Keep an open mobile editor
      // intact when the desktop saves a newer revision.
      for(const client of [phone,page]){
        await client.getByRole("button",{name:"Add to chat",exact:true}).click();
        await client.getByRole("button",{name:"Quick replies",exact:true}).click();
        const sheet=client.getByRole("dialog",{name:"Quick replies"});
        await sheet.getByLabel("Edit quick replies").click();
        await sheet.getByLabel("Reply 1",{exact:true}).fill(client===phone?"phone choice":"desktop choice");
      }
      const desktopReplies=page.getByRole("dialog",{name:"Quick replies"});
      const phoneReplies=phone.getByRole("dialog",{name:"Quick replies"});
      await desktopReplies.getByText("Save replies").click();
      await expect(desktopReplies.getByText("desktop choice")).toBeVisible();
      await phoneReplies.getByText("Save replies").click();
      await expect(phoneReplies.getByRole("alert")).toContainText("Replies changed");
      await expect(phoneReplies.getByLabel("Reply 1",{exact:true})).toHaveValue("phone choice");
      await phoneReplies.getByRole("button",{name:"Cancel",exact:true}).click();
      await expect(phoneReplies.getByText("desktop choice")).toBeVisible();
      for(const sheet of [desktopReplies,phoneReplies]) await sheet.getByRole("button",{name:"Close",exact:true}).click();
      const reviewKey={machineId:"node1",key:"review-v1:same-id"};
      const remarks=["one.ts","two.ts"].map((source,index)=>({source,id:"r"+index,note:"Fix "+source,status:"Pending"}));
      const savedReview=await hub.api<{revision:string}>(page.request,"POST","reviews",{...reviewKey,base:"",value:JSON.stringify(remarks)});
      await phone.getByRole("button",{name:"Add to chat",exact:true}).click();
      await phone.getByRole("button",{name:"Review comments"}).click();
      const board=phone.locator(".review-board");
      await expect(board).toContainText("Fix one.ts");
      await expect(board).toContainText("Fix two.ts");
      await board.getByLabel("Status 1").selectOption("Needs verification");
      await expect(board.getByLabel("Status 1")).toHaveValue("Needs verification");
      await board.screenshot({path:info.outputPath("review-phone.png")});
      const stale=await hub.api<{conflict:boolean;value:string}>(page.request,"POST","reviews",{...reviewKey,base:savedReview.revision,value:""});
      expect(stale.conflict).toBe(true);
      expect(JSON.parse(stale.value)[0].status).toBe("Needs verification");
      await board.getByText("Close review").click();
      await expect(otherInput).toHaveValue("Draft for node 1 only");
      const target = { kind: "pi", id: "same-id", cwd: "/game-hall" };
      const first = queue.apply({ ...target, action: "append", revision: "empty", text: "Pending A" });
      queue.apply({ ...target, action: "append", revision: first!.revision, text: "Pending B" });
      await expect(phone.getByText("Pending A", { exact: true })).toBeVisible({ timeout: 8000 });
      await phone.getByLabel("Move up 2", { exact: true }).click();
      await expect(page.locator(".shared-followups li").first()).toHaveText("Pending B", { timeout: 8000 });
      await phone.getByLabel("Edit queued message 1").click();
      await phone.getByLabel("Queued message", { exact: true }).fill("Phone update");
      await phone.locator(".shared-followups").getByText("Save", { exact: true }).click();
      await expect(page.locator(".shared-followups li").first()).toHaveText("Phone update", { timeout: 8000 });
      await phone.locator(".shared-followups").getByText("Pause", { exact: true }).click();
      await expect(page.locator(".shared-followups")).toContainText("Paused", { timeout: 8000 });
      await phone.screenshot({ path: info.outputPath("queue-mobile.png") });
      await phone.locator(".shared-followups").getByText("Clear", { exact: true }).click();
      await expect(page.locator(".shared-followups li")).toHaveCount(0, { timeout: 8000 });
      const response = await other.request.post(hub.url + "/api/push/notices", { headers: { origin:hub.url }, data: {
        action:"schedule", due:Date.now()+1200, machine:"node0", target:{ ...target, machineId:"node0", title:"Test reminder" },
      } });
      expect(response.status()).toBe(200);
      await expect(phone.locator(".hub-notices")).toContainText("Test reminder", { timeout:10000 });
      await expect(page.locator(".hub-notices")).toContainText("Test reminder", { timeout:10000 });
      await phone.screenshot({ path: info.outputPath("notice-mobile.png") });
      await phone.getByLabel("Dismiss notification", { exact:true }).click();
      await expect(page.locator(".hub-notices")).toHaveCount(0, { timeout:8000 });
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
    await button("Inbox").click();
    await panel.getByText("Title 0", { exact: true }).click();
    await expect(page.locator(".hub-workspace")).toHaveAttribute("data-machine", "node0", { timeout: 20000 });
    await expect(page.getByText("Live answer 0", { exact: true })).toBeVisible({ timeout: 15000 });
    await expect(page.getByText("Live answer 1", { exact: true })).toHaveCount(0);
    await expect(input).toHaveValue("");
    // The same project and session ID on different machines must open the chosen node.
    const machineButton = page.getByRole("button", { name: /^Machine: / });
    const machineMenu = page.getByRole("menu", { name: "Machines" });
    await machineButton.click();
    await machineMenu.getByRole("menuitem", { name: "View tasks on node1" }).click();
    await expect(machines).toHaveValue("node1");
    await expect(panel.locator(".hub-conversation-row")).toHaveCount(1);
    await button("Close").click();
    await machineButton.click();
    await expect(machineMenu.getByText("Title 0", { exact: true })).toBeVisible();
    await expect(machineMenu.getByText("Title 1", { exact: true })).toBeVisible();
    await expect(machineMenu).toBeInViewport({ ratio: 1 });
    await expect(machineMenu.locator(".hub-task-header").first()).toHaveCSS("display", "flex");
    await expect(machineMenu).toHaveCSS("width", "352px");
    await machineMenu.screenshot({ path: info.outputPath("machine-tasks.png") });
    await machineMenu.getByText("Title 1", { exact: true }).click();
    await expect(machineMenu).toHaveCount(0);
    await expect(page.getByText("Live answer 1", { exact: true })).toBeVisible();
    await expect(input).toHaveValue("Draft for node 1 only");
    await machineButton.click();
    await machineMenu.getByRole("menuitem", { name: "Open workspace on node0" }).click();
    await expect(page.getByText("Live answer 0", { exact: true })).toBeVisible();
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
    await page.setViewportSize({ width: 2160, height: 1359 });
    const sync = page.locator(".hub-bar").getByRole("group", { name: "Session sync" });
    await expect(sync).toHaveCount(1);
    await expect(sync.getByRole("button", { name: "Sync details" })).toContainText("node0");
    await expect(page.locator(".pi-chat > .pi-sync-marker")).toHaveCount(0);
    await expect(page.locator(".pi-session-bar .pi-sync-marker")).toHaveCount(0);
    for (const machineId of ["node0", "node1"]) {
      await hub.api(page.request, "POST", "bar", { action: "add", machineId, projectRoot: "/game-hall", cwd: "/game-hall", label: "game-hall" });
    }
    await expect(page.locator(".hub-bar .project-bottom-tab")).toHaveCount(2);
    const gaps = await page.locator(".hub-bar").evaluate(bar => {
      const machine = bar.querySelector(".hub-machine-menu > button")!.getBoundingClientRect();
      const search = bar.querySelector(":scope > .hub-machine-button")!.getBoundingClientRect();
      const tab = bar.querySelector(".project-bottom-tab")!.getBoundingClientRect();
      return [search.left - machine.right, tab.left - search.right];
    });
    expect(gaps).toEqual([4, 4]);
    const projectTabs = page.locator(".hub-bar .project-bottom-select");
    await expect(projectTabs.locator(".project-bottom-prefix")).toHaveText(["node0", "node1"]);
    await expect(projectTabs.locator(".project-bottom-prefix svg")).toHaveCount(2);
    await expect(projectTabs.locator(".machine-mark")).toHaveCount(0);
    await expect(projectTabs.locator(".project-bottom-label + .project-bottom-dot")).toHaveCount(2);
    const tabHint = page.locator(".project-preview");
    await projectTabs.first().locator(".project-bottom-prefix").hover();
    await expect(tabHint).toBeInViewport({ ratio: 1 });
    await expect(tabHint.locator("strong")).toHaveText("game-hall");
    await expect(tabHint.locator(".project-preview-heading span")).toHaveText("node0");
    await expect(tabHint.locator(".project-preview-path")).toHaveText("/game-hall");
    await expect(tabHint.locator(".project-preview-status")).toHaveText("1 running");
    await expect(tabHint.locator("kbd")).toHaveText(["Ctrl", "Alt", "1"]);
    const activity = tabHint.getByRole("list", { name: "Recent tasks" });
    await expect(activity).toContainText("Title 0");
    const now = Date.now();
    const taskRoute = "**/api/hub/nodes/node1/api/agent/running?tasks=1";
    const catalogRoute = /\/api\/hub\/nodes\/node1\/api\/(codex|claude)\/sessions\?limit=100&cwd=/;
    await page.route(catalogRoute, route => route.fulfill({ json: { sessions: [{ id: route.request().url().includes("/codex/") ? "done" : "failed" }] } }));
    await page.route(taskRoute, route => route.fulfill({ json: {
      serverNow: now, piProgress: { "same-id": { startedAt: now - 131000, updatedAt: now, activity: "Using read" } },
      messages: [
      { type: "running", runningSessionIds: ["same-id"] },
      { type: "notifications", notifications: [
        { kind: "pi", targetId: "other", cwd: "/elsewhere", title: "Another project", event: "completed", createdAt: Date.now() },
        { kind: "codex", targetId: "done", cwd: "/game-hall", title: "Review mobile layout", event: "completed", createdAt: Date.now() - 60000 },
        { kind: "claude", targetId: "failed", cwd: "/game-hall", title: "Run integration tests", event: "failed", createdAt: Date.now() - 30000 },
      ] },
    ] } }));
    await projectTabs.nth(1).locator(".project-bottom-dot").hover();
    await expect(tabHint.locator(".project-preview-heading span")).toHaveText("node1");
    await expect(activity.locator("li button > span:not(.task-meta)")).toHaveText(["Title 1", "Run integration tests", "Review mobile layout"]);
    await expect(activity).toContainText("2m 11s");
    await expect(activity).toContainText("Using read");
    await expect(activity.locator("time")).toHaveCount(3);
    await expect(tabHint).toBeInViewport({ ratio: 1 });
    await page.unroute(taskRoute);
    await page.unroute(catalogRoute);
    await page.screenshot({ path: info.outputPath("tab-hint.png") });
    const dark = await page.evaluate(() => document.documentElement.classList.contains("dark"));
    await page.evaluate(() => document.documentElement.classList.toggle("dark"));
    await page.screenshot({ path: info.outputPath("tab-hint-alternate.png") });
    await page.evaluate(value => document.documentElement.classList.toggle("dark", value), dark);
    await activity.getByRole("button", { name: /Title 1/ }).click();
    await expect(tabHint).toHaveCount(0);
    await expect(page.getByText("Live answer 1", { exact: true })).toBeVisible();
    await expect(input).toHaveValue("Draft for node 1 only");
    await projectTabs.first().hover();
    await tabHint.getByRole("button", { name: "View all project tasks" }).click();
    const projects = panel.getByRole("combobox", { name: "Filter tasks by project" });
    await expect(machines).toHaveValue("node0");
    await expect(projects.locator("option:checked")).toHaveText("game-hall");
    await expect(panel.locator(".hub-conversation-row")).toHaveCount(1);
    await panel.getByText("Title 0", { exact: true }).click();
    await expect(page.getByText("Live answer 0", { exact: true })).toBeVisible();
    await expect(input).toHaveValue("");
    await projectTabs.first().press("ArrowUp");
    await expect(tabHint).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(tabHint).toHaveCount(0);
    const finger = { pointerType: "touch", pointerId: 4, isPrimary: true };
    await projectTabs.nth(1).dispatchEvent("pointerdown", finger);
    await expect(tabHint.locator(".project-preview-heading span")).toHaveText("node1");
    await projectTabs.nth(1).dispatchEvent("pointerup", finger);
    await projectTabs.nth(1).dispatchEvent("click", { detail: 1 });
    await expect(tabHint).toBeVisible();
    await expect(page.getByText("Live answer 0", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    const footer = page.locator(".hub-status-host");
    await expect(footer.locator(".hub-git")).toContainText("main+12−5");
    await expect(footer.locator(".hub-latency")).toContainText("ms");
    nodes[0].setSummary({ projects: [project("/game-hall", "game-hall", { state: "approval", working: 1, approval: 1 })] });
    await projectTabs.first().locator(".project-bottom-label").hover();
    await expect(tabHint).toContainText("1 waiting for you");
    await page.screenshot({ path: info.outputPath("tab-waiting.png") });
    const waiting = footer.getByRole("button", { name: "Waiting tasks (1)" });
    await waiting.hover();
    const hint = page.getByRole("tooltip").filter({ hasText: "Waiting across online machines" });
    await expect(hint).toBeInViewport({ ratio: 1 });
    const hintBox = (await hint.boundingBox())!;
    expect(hintBox.y + hintBox.height).toBeLessThan((await waiting.boundingBox())!.y);
    await waiting.click();
    await expect(button("Waiting")).toHaveAttribute("aria-pressed", "true");
    const pending = panel.getByRole("button", { name: /1 waiting.*Open project/ });
    await expect(pending).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("waiting.png") });
    const sheet = (await panel.locator("section").boundingBox())!;
    expect(Math.abs(sheet.y + sheet.height / 2 - page.viewportSize()!.height / 2)).toBeLessThan(2);
    await button("Close").click();
    nodes[0].setSummary({ projects: [project("/game-hall", "game-hall", { state: "working", working: 1 })] });
    await expect(waiting).toHaveCount(0);
    await footer.getByRole("button", { name: "Running tasks (2)" }).click();
    await expect(button("Running")).toHaveAttribute("aria-pressed", "true");
    await expect(panel.locator(".hub-conversation-row")).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    const keyErrors: string[] = [];
    page.on("console", message => { if (message.text().includes("same key")) keyErrors.push(message.text()); });
    const details = footer.getByRole("button", { name: "Session info" });
    await details.click();
    await expect(page.locator(".session-info-popover")).toBeInViewport();
    await details.click();
    await expect(page.locator(".session-info-popover")).toBeHidden();
    expect(keyErrors).toEqual([]);
    await footer.getByTitle("Manage branches · main").click();
    await expect(page.getByTitle("Create, switch, or delete branches")).toHaveAttribute("aria-pressed", "true");
    await footer.getByTitle(/3 changed files/).click();
    await expect(page.getByTitle("Review and stage working-tree changes")).toHaveAttribute("aria-pressed", "true");
    await page.getByTitle("Close Git Review", { exact: true }).click();
    await page.mouse.move(10, 10);
    const tabs = (await page.locator(".hub-bar .project-bottom-bar").boundingBox())!;
    const status = (await sync.boundingBox())!;
    expect(status.x).toBeGreaterThanOrEqual(tabs.x + tabs.width);
    expect(status.x + status.width).toBeGreaterThan(2140);
    expect(Math.abs(status.y + status.height / 2 - tabs.y - tabs.height / 2)).toBeLessThan(3);
    await page.screenshot({ path: info.outputPath("desktop-sync.png"), animations: "disabled" });
    await sync.getByRole("button", { name: "Sync details" }).click();
    await expect(sync).toContainText("Hub read through");
    await expect(sync).toContainText(/(Revision check|Session reload) · [0-9]+ ms/);
    await expect(sync.getByRole("button", { name: "Resync" })).toBeInViewport();
    expect((await sync.locator(".pi-sync-info").boundingBox())!.y).toBeLessThan(status.y);
    await page.screenshot({ path: info.outputPath("desktop-sync-open.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(sync.getByRole("button", { name: "Resync" })).toBeHidden();
    await page.setViewportSize({ width: 960, height: 800 });
    for (let index = 0; index < 6; index++) {
      const cwd = "/extra-project-" + index;
      await hub.api(page.request, "POST", "bar", { action: "add", machineId: "node0", projectRoot: cwd, cwd, label: cwd.slice(1) });
    }
    await expect(page.locator(".hub-bar .project-bottom-tab")).toHaveCount(8);
    await projectTabs.last().hover();
    await expect(tabHint).toBeInViewport({ ratio: 1 });
    await expect(tabHint).toContainText("Closed");
    await page.screenshot({ path: info.outputPath("tab-hint-wrapped.png") });
    const preview = (await tabHint.boundingBox())!;
    expect(preview.y + preview.height).toBeLessThan((await page.locator(".hub-bar").boundingBox())!.y);
    await page.mouse.move(10, 10);
    await expect(tabHint).toHaveCount(0);
    await expect(sync).toBeInViewport();
    expect(await page.locator(".hub-bar").evaluate(bar => {
      const right = bar.querySelector(".hub-status-host")!.getBoundingClientRect();
      const entries = Array.from(bar.querySelectorAll(".project-bottom-tab"));
      const nav = bar.querySelector(".project-bottom-bar")!;
      return nav.getBoundingClientRect().right <= right.left && nav.scrollWidth > nav.clientWidth &&
        entries.every(tab => tab.getBoundingClientRect().top === entries[0].getBoundingClientRect().top) && right.right <= innerWidth;
    })).toBe(true);
    await page.setViewportSize({ width: 2160, height: 1359 });
    await checkBottom(false);
    await page.setViewportSize({ width: 680, height: 800 });
    await expect(sync).toBeInViewport();
    await expect(details).toBeInViewport();
    await expect(footer.locator(".hub-git")).toBeHidden();
    expect(await page.locator(".hub-bar").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.setViewportSize({ width: 390, height: 812 });
    await expect(footer).toHaveCount(0);
    await expect(page.getByRole("navigation", { name: "Mobile navigation" })).toHaveCount(1);
    await expect(page.locator("iframe")).toHaveCount(0);
    await page.setViewportSize({ width: 320, height: 640 });
    const latency = page.locator(".hub-mobile-latency");
    await expect(latency).toHaveAccessibleName(/^node0 connection · [0-9]+ ms$/);
    await expect(latency).toBeInViewport({ ratio: 1 });
    const heading = page.locator(".project-mobile-location");
    await expect(heading.locator(".project-mobile-machine")).toHaveText("node0");
    await expect(heading).toHaveText("node0game-hall");
    expect(await heading.evaluate(el => {
      const [machine, project] = Array.from(el.children);
      return machine.getBoundingClientRect().right < project.getBoundingClientRect().left
        && project.scrollWidth <= project.clientWidth;
    })).toBe(true);
    const add = page.getByRole("button", { name: "Add to chat", exact: true });
    await expect(add).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(add.locator("svg")).toHaveAttribute("width", "17");
    expect((await add.boundingBox())!.width).toBeGreaterThanOrEqual(38);
    await page.screenshot({ path: info.outputPath("compact-header.png"), animations: "disabled" });
    const healthPath = /\/api\/hub\/nodes\/node0\/api\/home\?.*health=1/;
    let checks = 0;
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    await page.route(healthPath, async route => {
      checks++;
      await hold;
      await route.continue();
    });
    await latency.click();
    const connection = page.getByRole("dialog", { name: "node0 connection" });
    await expect(connection.getByLabel("node0 status")).toContainText("ms round trip");
    await expect(connection.getByLabel("node1 status")).toHaveCount(0);
    const checkLatency = async () => {
      const ms = (await latency.innerText()).replace("ms", "").trim();
      expect(ms).toMatch(/^\d+$/);
      await expect(connection.getByLabel("node0 status")).toContainText(ms + " ms round trip");
    };
    await checkLatency();
    expect(checks).toBe(0);
    try {
      await connection.getByRole("button", { name: "Check status" }).click();
      await expect(latency).toHaveAccessibleName("node0 connection · Checking");
      await expect(connection.getByLabel("node0 status")).toContainText("Checking…");
      await expect.poll(() => checks).toBe(1);
    } finally { release(); }
    await expect(latency).toContainText("ms");
    await checkLatency();
    await page.unroute(healthPath);
    await page.screenshot({ path: info.outputPath("mobile-connection.png") });
    await connection.getByRole("button", { name: "Done" }).click();
    await expect(connection).toHaveCount(0);
    expect(await heading.evaluate(el => {
      const project = el.lastElementChild!;
      const old = project.textContent;
      project.textContent = "a very long project title".repeat(10);
      const header = el.closest("header")!;
      const fits = header.scrollWidth <= header.clientWidth && project.scrollWidth > project.clientWidth
        && el.getBoundingClientRect().right <= header.querySelector(".hub-mobile-latency")!.getBoundingClientRect().left;
      project.textContent = old;
      return fits;
    })).toBe(true);
    await page.setViewportSize({ width: 390, height: 812 });
    const slide = async (from: number, to: number) => {
      await heading.evaluate((el, [x, end]) => {
        const point = (clientX: number) => new Touch({ identifier: 1, target: el, clientX, clientY: 24 });
        el.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [point(x)] }));
        el.dispatchEvent(new TouchEvent("touchend", { bubbles: true, changedTouches: [point(end)] }));
      }, [from, to]);
    };
    await slide(10, 120);
    await expect(panel).toBeHidden();
    await slide(190, 80);
    await expect(button("Recent sessions")).toHaveAttribute("aria-pressed", "true");
    await button("Close").click();
    await slide(70, 185);
    await expect(button("Inbox")).toHaveAttribute("aria-pressed", "true");
    await button("Close").click();
    await page.getByRole("button", { name: "Switch project", exact: true }).click();
    await page.getByRole("button", { name: "Machines and more" }).click();
    await button("View tasks for node1 · game-hall").click();
    await expect(machines).toHaveValue("node1");
    await expect(panel.locator(".hub-conversation-row")).toHaveCount(1);
    await expect(panel.getByText("Title 1", { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("mobile-project-tasks.png") });
    await machines.selectOption("");
    await expect(panel.getByRole("heading", { name: "In progress · 2" })).toBeVisible();
    await page.screenshot({ path: info.outputPath("inbox.png") });
    const mode = panel.getByLabel("Task view");
    const firstTask=panel.locator(".hub-conversation-row > button:first-of-type").first();
    await firstTask.dispatchEvent("pointerdown",{pointerId:9,pointerType:"touch",isPrimary:true});
    await expect(panel.getByText("Stop turn",{exact:true})).toBeVisible();
    await firstTask.dispatchEvent("pointerup",{pointerId:9,pointerType:"touch",isPrimary:true});
    await mode.selectOption("report");
    await expect(panel.getByText("Running now · 2")).toBeVisible();
    await mode.selectOption("launch");
    await panel.getByText("Clear results").click();
    const starts:string[]=[];
    await page.route(/\/api\/hub\/nodes\/node[01]\/api\/(codex|claude)\/chat$/,route=>{
      starts.push(route.request().url());
      return route.fulfill({json:{threadId:"test-a",sessionId:"test-b"}});
    });
    const workflow=panel.locator(".workflow");
    await workflow.locator("summary").first().click();
    await workflow.getByLabel("Workflow template").selectOption({label:"Release readiness"});
    await workflow.getByText("Import / export JSON").click();
    await workflow.getByText("Export template").click();
    const plan=JSON.parse(await workflow.getByLabel("Workflow JSON").inputValue());
    expect(plan.steps[1].after).toEqual([0]);
    await workflow.getByText("Load without running").click();
    await workflow.getByText("Dependency map").click();
    for(const label of [1,2,1,2])await workflow.getByLabel("Link step "+label).click();
    await expect(workflow.locator("svg path[stroke-width]")).not.toHaveCount(0);
    await workflow.getByText("Dependency map").click();
    await expect(workflow.getByText("Approve step 2")).toBeDisabled();
    await workflow.locator("summary").first().click();
    await panel.getByLabel("Template 1").selectOption({label:"Review changes"});
    await panel.getByText("+ Add task").click();
    await panel.getByLabel("Agent 2").selectOption("claude");
    await panel.getByLabel("Instructions 2").fill("Summarize");
    await mode.selectOption("report");
    await mode.selectOption("launch");
    await expect(panel.getByLabel("Instructions 2")).toHaveValue("Summarize");
    await expect(panel.getByLabel("Agent 2")).toHaveValue("claude");
    expect(starts).toHaveLength(0);
    page.once("dialog",d=>d.accept());
    await panel.getByText("Review and start").click();
    const outcomes=panel.locator(".hub-launch article");
    await expect(outcomes).toHaveCount(2);
    await expect(outcomes.getByRole("button",{name:/^Open ·/})).toHaveCount(2);
    await page.route("**/api/hub/nodes/*/api/codex/sessions/test-a?*",route=>route.fulfill({json:{recentMessages:[{role:"assistant",text:"Review complete"}]}}));
    const codexResult=outcomes.filter({hasText:"codex"});
    await codexResult.getByText("Refresh response").click();
    await expect(codexResult).toContainText("Review complete");
    expect(new Set(starts.map(url=>url.split("/nodes/")[1].split("/")[0])).size).toBe(2);
    await panel.locator(".hub-launch").screenshot({path:info.outputPath("mobile-launch.png")});
    await panel.getByLabel("Instructions 1").fill("First succeeds");
    await panel.getByText("+ Add task").click();
    await panel.getByLabel("Instructions 2").fill("Retain this instruction");
    await panel.getByLabel("Agent 2").selectOption("claude");
    await page.route("**/api/hub/nodes/*/api/claude/chat",route=>route.fulfill({status:503}));
    await page.route("**/api/hub/nodes/*/api/codex/chat",route=>route.fulfill({json:{threadId:"test-c"}}));
    page.once("dialog",d=>d.accept());
    await panel.getByText("Review and start").click();
    await expect(panel.getByLabel("Instructions 1")).toHaveValue("Retain this instruction");
    await expect(panel.getByLabel("Agent 1")).toHaveValue("claude");
    await expect(panel.getByText("Review and start")).toBeDisabled();
    await panel.getByRole("button",{name:"I checked · Task did not start"}).click({timeout:7000});
    await expect(panel.getByText("Review and start")).toBeEnabled();
    page.once("dialog",d=>d.accept());
    await panel.getByText("Clear drafts").click();
    await expect(panel.getByLabel("Instructions 1")).toHaveValue("");
    await workflow.locator("summary").first().click();
    const calls:{text:string;url:string}[]=[];
    const launchRoute="**/api/hub/nodes/*/api/codex/chat";
    const stateRoute="**/api/hub/nodes/node0/api/agent/running?tasks=1";
    const sessionList="**/api/hub/nodes/node0/api/codex/sessions?limit=100*";
    await page.route(launchRoute,route=>{
      calls.push({text:route.request().postDataJSON().text,url:route.request().url()});
      return route.fulfill({json:{threadId:"flow"+calls.length}});
    });
    await page.route(stateRoute,route=>route.fulfill({json:{messages:[{type:"notifications",notifications:[{kind:"codex",targetId:"flow1",event:"completed",cwd:"/game-hall",title:"Check",createdAt:Date.now()}]}]}}));
    await page.route(sessionList,route=>route.fulfill({json:{sessions:[{id:"flow1"}]}}));
    await page.route("**/api/hub/nodes/node0/api/codex/sessions/flow1?*",route=>{
      if (new URL(route.request().url()).searchParams.get("workflowResult") !== "1")
        return route.fulfill({json:{recentMessages:[{role:"assistant",text:"Preview only"}]}});
      return route.fulfill({json:{workflowResult:{status:"completed",text:"Workflow evidence",truncated:false}}});
    });
    await workflow.getByLabel("Step 1 project").selectOption({label:"node0 · game-hall"});
    await workflow.getByLabel("Step 2 project").selectOption({label:"node1 · game-hall"});
    expect(await workflow.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBeTruthy();
    await workflow.evaluate(el=>el.scrollIntoView({block:"start"}));
    await page.screenshot({path:info.outputPath("workflow-phone.png")});
    page.once("dialog",d=>d.accept());
    await workflow.getByText("Review automatic run").click();
    await expect.poll(()=>calls.length,{timeout:12000}).toBe(2);
    expect(calls[0].url).toContain("/node0/");
    expect(calls[1].url).toContain("/node1/");
    expect(calls[1].text).toContain("Workflow evidence");
    await workflow.getByText("Pause workflow").click();
    page.once("dialog",d=>d.accept());
    await workflow.getByText("Reset run").click();
    let backgroundStarts=0;
    nodes[0].route("/api/codex/chat", (req,res)=>{
      req.resume();
      backgroundStarts++;
      res.writeHead(200,{"content-type":"application/json"});
      res.end(JSON.stringify({threadId:"bg-task"}));
    });
    await workflow.getByLabel("Step 1 project").selectOption({label:"node0 · game-hall"});
    await workflow.getByLabel("Step 2 project").selectOption({label:"node1 · game-hall"});
    await workflow.getByText("Hub background run").click();
    page.once("dialog",d=>d.accept());
    await workflow.getByText("Review background run").click({timeout:8000});
    await expect(workflow.getByText("Pause background run")).toBeVisible();
    await mode.selectOption("report");
    await expect.poll(()=>backgroundStarts,{timeout:17000}).toEqual(1);
    await mode.selectOption("launch");
    await workflow.locator("summary").first().click();
    await workflow.getByText("Hub background run").click();
    await expect(workflow.getByText("Open chat 1")).toBeVisible();
    await workflow.getByText("Pause background run").click();
    await expect(workflow.getByText("Resume background run")).toBeVisible();
    await page.unroute(stateRoute);
    await page.unroute(sessionList);
    await page.unroute(launchRoute);
    await page.evaluate(()=>window.dispatchEvent(new Event("online")));
    await mode.selectOption("usage");
    const usage = panel.getByRole("region",{name:"Machine usage"});
    await expect(usage).toContainText("60 tokens · 2/2 machines");
    await expect(usage).toContainText("74% remaining");
    await expect(usage).toContainText("No provider quota reported");
    await usage.screenshot({path:info.outputPath("usage.png")});
    await mode.selectOption("history");
    await expect(panel.locator(".hub-conversation-row")).toHaveCount(4);
    await expect(panel.getByRole("heading", { name: / · 2$/ })).toHaveCount(2);
    await expect(panel.locator(".hub-conversation-row").first()).toContainText("1m 5s");
    await expect(panel.locator(".hub-conversation-row").first()).toContainText("example.ts");
    await button("Failed").click();
    await expect(panel.locator(".hub-conversation-row")).toHaveCount(2);
    await page.screenshot({ path: info.outputPath("timeline.png") });
    await page.route(reviewTasks, route => route.abort("internetdisconnected"));
    await button("Refresh results").click();
    await expect(panel.locator(".hub-conversation-row").filter({ hasText: "Cached" })).toHaveCount(1);
    await page.unroute(reviewTasks);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(panel.locator(".hub-conversation-row").filter({ hasText: "Cached" })).toHaveCount(0);
    await expect(panel.locator(".hub-conversation-row")).toHaveCount(2);
    await mode.selectOption("board");
    await page.route(reviewTasks, route => route.fulfill({ json: { messages: [
      { type: "codex_runtimes", runtimes: [{ threadId: "cmd", state: "approval", cwd: "/game-hall", progress: { title: "Mobile review" } }] },
    ] } }));
    await button("Refresh results").click();
    await expect(task("Mobile review")).toBeVisible();
    await task("Mobile review").getByText("Review request").click();
    await expect(button("Allow once")).toBeVisible();
    expect(await panel.locator(".hub-inbox-action").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await panel.locator(".hub-inbox-action").screenshot({ path: info.outputPath("approval-mobile.png") });
    await page.unroute(reviewTasks);
    await button("Close").click();
    await page.locator(".mobile-main-nav").getByLabel("Files").click();
    await checkBottom(true);
    await page.locator(".sidebar-open").evaluate(async el => {
      await Promise.all(el.getAnimations().map(animation => animation.finished));
    });
    await page.screenshot({ path: info.outputPath("native-mobile.png") });
    await page.setViewportSize({ width: 320, height: 640 });
    await page.locator(".mobile-main-nav").getByLabel("Chats").click();
    await checkBottom(true);
    await page.locator(".hub-shell").evaluate(el => { el.style.paddingBottom = "34px"; });
    await checkBottom(true);
    await page.locator(".hub-shell").evaluate(el => { el.style.removeProperty("padding-bottom"); });
    await page.setViewportSize({ width: 1280, height: 800 });
    await checkBottom(false);
    await page.getByLabel("Projects and sessions").click();
    await button("Saved").click();
    await expect(page).toHaveTitle(/4 unread/, { timeout: 18000 });
    await nodes[1].close();
    await panel.getByText("Title 1", { exact: true }).click();
    await expect(panel.getByText("Saved answer 1")).toBeVisible();
    await expect(panel).not.toContainText("hidden");
    await expect(button("Open live conversation")).toHaveCount(0, { timeout: 15000 });
    await page.screenshot({ path: info.outputPath("saved.png") });
    await button("Remove saved copy").click();
    await expect(panel.getByText("No saved conversations yet.")).toBeVisible();
    await button("Inbox").click();
    await panel.getByText("Title 0", { exact: true }).click({ timeout: 30000 });
    await expect(panel).toBeHidden();
    await expect.poll(() => paths.some(url => url.includes("/api/hub/nodes/node0/api/sessions/same-id?")), { timeout: 15000 }).toBe(true);
    expect(paths.some(path => path.includes("/reports/summary.md"))).toBe(false);
    await page.route("**/api/hub/nodes/node0/api/file-index?*basename=summary.md", route =>
      route.fulfill({ json: { matches: ["reports/summary.md"], truncated: false } }));
    await page.route("**/api/hub/nodes/node0/api/files/game-hall/reports/summary.md?*", route =>
      route.fulfill({ json: { content: "# Node zero report", language: "markdown", size: 18, mtimeMs: 10 } }));
    await page.getByRole("link", { name: "summary.md" }).click({ timeout: 10000 });
    await expect(page.getByRole("heading", { name: "Node zero report" })).toBeVisible();
    expect(paths.filter(url => url.startsWith("http") && new URL(url).origin !== hub.url)).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await hub.stop();
    await Promise.all(nodes.map(node => node.close()));
  }
});
