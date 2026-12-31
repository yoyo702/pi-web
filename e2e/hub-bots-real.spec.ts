import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import type { BotView } from "@/lib/bot-types";
import { createHub } from "./support/hub";
import { createRepository, createServer } from "./support/server";

/**
 * A Bot on one real machine that works on another one, through a real hub. Part of `npm run test:e2e:hub-real`.
 * The only model is a local program that answers by what it is asked; nothing here is the user's.
 */
const basePort = Number(process.env.PI_WEB_E2E_PORT ?? "30142") + 430, DIST = ".next-hub-real";
type Name = "home" | "lab";
let root: string, model: Server, hub: ReturnType<typeof createHub>;
const machines = {} as Record<Name, ReturnType<typeof createServer>>;
const shop = () => join(root, "lab", "projects", "shop");

/** The Bot starts one piece of work and reports; the work writes a file. */
function answer(messages: { role: string; content: unknown }[], tools: string[]): string | [string, object] {
  const text = ({ content }: { content: unknown }) => typeof content === "string" ? content : (content as { text?: string }[] ?? []).map((part) => part.text ?? "").join("");
  const last = messages.map((message) => ({ role: message.role, text: text(message) })).filter((message) => !message.text.startsWith("<bot-state>")).at(-1)!;
  if (last.text.includes("review sample")) return "Sample reviewed.";
  if (tools.includes("bot_work")) {
    if (last.role === "user" && last.text.includes("Remember price format"))
      return ["bot_memory", { action: "save", title: "Price format", summary: "Amounts in cents", body: "Amounts are listed in cents." }];
    if (last.role === "tool" && last.text.includes('"saved"')) return "Remembered.";
    const deliver = last.role === "user" && last.text.match(/Request delivery of ([a-z0-9-]+)/i);
    if (deliver) return ["bot_deliver_work", { id: deliver[1], action: "merge", summary: "Adds the price list", verify: "Check the tea price" }];
    if (last.role === "user" && last.text.includes("【Bot 回报】")) return "The shop has its price list now.";
    return last.role === "user" ? ["bot_start_work", { project: "lab/shop", title: "Add prices", task: "Write prices.txt", access: "write" }] : "Started on the other machine.";
  }
  return last.role === "user" ? ["write", { path: "prices.txt", content: "tea 3\n" }] : "Wrote prices.txt.";
}

test.beforeAll(async ({ playwright }) => {
  test.setTimeout(300_000);
  rmSync(resolve(DIST), { recursive: true, force: true });
  root = realpathSync(mkdtempSync(join(tmpdir(), "tianforge-e2e-hub-bots-")));
  model = createHttpServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { messages, tools = [] } = JSON.parse(body) as { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] };
    const said = answer(messages, tools.map((tool) => tool.function.name)), call = Array.isArray(said);
    const delta = call ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${messages.length}`, type: "function", function: { name: said[0], arguments: JSON.stringify(said[1]) } }] } : { role: "assistant", content: said };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ id: "x", model: "fake", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((done) => { model.listen(0, "127.0.0.1", done); });
  const { port } = model.address() as AddressInfo;
  for (const [index, name] of (["home", "lab"] as const).entries()) {
    const home = join(root, name), agent = join(home, ".pi", "agent"), folder = join(home, "projects", name === "lab" ? "shop" : "site");
    mkdirSync(agent, { recursive: true }); mkdirSync(join(home, "projects"));
    writeFileSync(join(home, ".gitconfig"), "[user]\nname = Test\nemail = test@example.com\n");
    writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake" }));
    writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "fake", name: "fake", contextWindow: 200000, maxTokens: 4096 }] } } }));
    createRepository(folder);
    machines[name] = createServer({ script: "server/pi-web-server.js", port: basePort + 1 + index, home, env: { PI_WEB_NEXT_DIST_DIR: `${DIST}/dev${index + 1}`, PI_WEB_INSTANCE_NAME: name, PI_WEB_SCHEDULER_DISABLED: "1" } });
  }
  hub = createHub(basePort, basePort + 5, [], `${DIST}/hub`, "hub");
  await Promise.all([hub.start(), machines.home.start(), machines.lab.start()]);
  const request = await playwright.request.newContext();
  await hub.signIn(request);
  for (const [name, { url }] of Object.entries(machines)) {
    const headers = { Origin: url }, folder = join(root, name, "projects", name === "lab" ? "shop" : "site");
    await request.post(`${url}/api/cwd/validate`, { headers, data: { cwd: folder } });
    await request.patch(`${url}/api/projects`, { headers, data: { changes: [{ type: "add", projectRoot: folder, label: name === "lab" ? "shop" : "site" }] } });
    const { token } = await (await request.post(`${url}/api/hub-link/create`, { headers, data: {} })).json() as { token: string };
    await hub.api(request, "POST", "machines", { link: `${url}/hub-link#token=${token}` });
  }
  await request.dispose();
});

test.afterAll(async () => {
  await Promise.all([hub?.stop(), machines.home?.stop(), machines.lab?.stop()]);
  model?.closeAllConnections(); model?.close();
  if (root) rmSync(root, { recursive: true, force: true });
  rmSync(resolve(DIST), { recursive: true, force: true });
});

test("the first Bot is made from the Hub's own bar", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1360, height: 860 });
  await hub.signIn(page.request);
  await page.goto(`${hub.url}/hub`);
  const list = page.getByRole("region", { name: "Bots", exact: true });
  await expect(page.getByRole("textbox", { name: /message/i }).first()).toBeVisible({ timeout: 90_000 });
  await list.getByRole("button", { name: "New Bot" }).click();
  const fresh = page.getByRole("main", { name: "New Bot" });
  await fresh.getByLabel("Name", { exact: true }).fill("First", { timeout: 60_000 });
  await fresh.getByRole("button", { name: /^Create/ }).click();
  await expect(list.getByRole("button", { name: /First/ }).first()).toBeVisible({ timeout: 60_000 });
  const { url } = machines.home, [{ id }] = (await (await page.request.get(`${url}/api/bots`)).json()).bots as BotView[];
  expect((await page.request.patch(`${url}/api/bots`, { headers: { Origin: url }, data: { action: "delete", id } })).ok()).toBe(true);
});

test("a Bot is given a project of another machine, works there, and requests a reviewed merge in chat", async ({ page }, info) => {
  test.setTimeout(240_000);
  const { url } = machines.home, headers = { Origin: url };
  const bots = async (): Promise<BotView[]> => (await (await page.request.get(`${url}/api/bots`)).json()).bots;
  await page.request.patch(`${url}/api/bots`, { headers, data: { action: "create", bot: { name: "Keeper", role: "Look after the shop" } } });
  await expect.poll(async () => (await (await page.request.get(`${url}/api/bots/machines`)).json()).machines, { timeout: 60_000 })
    .toMatchObject([{ name: "lab", state: "online", projects: [{ projectRoot: shop(), label: "shop" }] }]);

  await page.setViewportSize({ width: 1360, height: 860 });
  await hub.signIn(page.request);
  await page.goto(`${hub.url}/hub`);
  await page.getByRole("button", { name: /Keeper/ }).first().click();
  const panel = page.getByRole("region", { name: "Keeper panel" });
  await panel.getByRole("button", { name: "Settings of Keeper" }).click({ timeout: 90_000 });
  const settings = page.getByRole("main", { name: "Keeper" });
  await settings.getByRole("button", { name: /^Projects/ }).click();
  await settings.getByLabel("Add project", { exact: true }).selectOption({ label: "shop" });
  await expect(settings.getByLabel("Access to lab/shop")).toHaveValue("worktree");
  const probe=createHttpServer();
  await new Promise<void>(resolve=>probe.listen(0,"127.0.0.1",resolve));
  const previewPort=(probe.address() as AddressInfo).port;
  await new Promise<void>(resolve=>probe.close(()=>resolve()));
  const previewUrl="http://127.0.0.1:"+previewPort;
  await settings.getByText("Checks and services").click();
  await settings.getByRole("button",{name:"Add service"}).click();
  await settings.getByLabel("New service name").fill("Shop preview");
  await settings.getByLabel("New service command").fill(
    JSON.stringify(process.execPath)+' -e '+JSON.stringify(
      "require('node:http').createServer((_,res)=>res.end(require('node:fs').readFileSync('prices.txt'))).listen("+previewPort+",'127.0.0.1')"));
  await settings.getByLabel("New service address").fill(previewUrl);
  await settings.getByRole("button",{name:"Add this service"}).click();
  await expect(settings.getByLabel("Service name",{exact:true})).toHaveValue("Shop preview");
  await page.screenshot({ path: info.outputPath("projects.png") });
  await expect.poll(async () => (await bots())[0].grants).toMatchObject([{ machine: { name: "lab" }, projectRoot: shop() }]);
  await settings.getByRole("button", { name: "Back" }).click();

  const box = page.getByRole("textbox", { name: /message/i }).first();
  await box.fill("Add a price list to the shop");
  await box.press("Enter");
  const task = panel.getByRole("group", { name: "To merge" });
  await expect(task).toContainText("Add prices", { timeout: 120_000 });
  await expect(task).toContainText("lab/shop");
  await expect(page.getByText("The shop has its price list now.")).toBeVisible({ timeout: 60_000 });
  await page.screenshot({ path: info.outputPath("tasks.png") });
  const [work] = (await bots())[0].works;
  expect(work).toMatchObject({ status: "done", change: { files: 1 }, dispatched: true });
  // Nothing of it is a Bot over there.
  expect((await (await page.request.get(`${machines.lab.url}/api/bots`)).json()).bots).toEqual([]);

  // A legacy machine can still show the real Git / Explorer comparison,
  // but it cannot provide the reviewed version needed for approval.
  await page.route("**/api/bots?*diff=1", route => route.fulfill({ json: { readOnly: true, result: "## Summary\n\n- **Tea**" } }), { times: 1 });
  await task.getByRole("button", { name: "Review changes Add prices" }).click();
  const review = page.getByRole("dialog", { name: "Review changes" });
  await expect(review.getByRole("heading", { name: "Summary" })).toBeVisible();
  await expect(review).toContainText("Read-only comparison");
  await expect(review).toContainText("tea 3", { timeout: 30000 });
  await expect(review.getByRole("button", { name: "Merge into " + work.worktree!.base })).toBeDisabled();
  await review.getByRole("button", { name: "Refresh" }).click();
  await expect(review).toContainText("Wrote prices.txt.");
  await expect(review).toContainText("tea 3");
  await expect(review.getByRole("button", { name: "prices.txt" })).toBeVisible();
  const preview=review.locator(".bot-preview").filter({hasText:"Shop preview"});
  await preview.getByRole("button",{name:"Start",exact:true}).click();
  await expect(preview.getByRole("button",{name:"Stop",exact:true})).toBeEnabled({timeout:30_000});
  await expect(review.getByRole("button",{name:"Merge into "+work.worktree!.base})).toBeDisabled();
  expect(await (await page.request.get(previewUrl)).text()).toContain("tea 3");
  await preview.getByRole("button",{name:"Stop",exact:true}).click();
  await expect(preview.getByRole("button",{name:"Start",exact:true})).toBeEnabled();
  await review.getByRole("button", { name: "Close" }).click();
  await box.fill("Request delivery of " + work.id);
  await box.press("Enter");
  const card = page.locator(".bot-delivery-card").filter({ hasText: "Adds the price list" });
  await expect(card).toBeVisible({ timeout: 30_000 });
  await task.getByRole("button", { name: "Merge Add prices" }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Review changes Add prices" }).click({ timeout: 30_000 });
  await expect(review).toContainText("Check the tea price");
  await expect(review).toContainText("tea 3");
  await expect(review.getByRole("button", { name: "Decline" })).toBeVisible();
  await review.getByRole("button", { name: "Merge into " + work.worktree!.base }).click();
  await expect.poll(() => { try { return readFileSync(join(shop(), "prices.txt"), "utf8"); } catch { return null; } }, { timeout: 30_000 }).toBe("tea 3\n");
  await expect(panel.getByRole("group", { name: "Today" })).toContainText("merged");

  await panel.getByRole("button", { name: "Open Add prices" }).click();
  await expect(page.getByText("Wrote prices.txt.").first()).toBeVisible({ timeout: 90_000 });
  const back = page.getByRole("button", { name: "Back to Keeper", exact: true });
  await expect(back).toBeVisible();
  await expect(back).toContainText("Add prices");
  await page.screenshot({ path: info.outputPath("session.png") });
  await back.click();
  await expect(page.getByText("Request delivery of " + work.id, { exact: true }).first()).toBeVisible();
  await expect(panel).toBeVisible();
  await expect(back).toBeHidden();

  await box.fill("Remember price format");
  await box.press("Enter");
  const change = page.locator(".bot-memory-change");
  await expect(change).toContainText("Price format", { timeout: 30_000 });
  const titles = async () => (await bots())[0].memories.map(note => note.title);
  await expect.poll(titles).toContain("Price format");
  await change.getByRole("button", { name: "Undo change", exact: true }).click();
  const undoDialog = page.getByRole("alertdialog", { name: "Undo this change?" });
  await expect(undoDialog).toContainText("Price format");
  await undoDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(undoDialog).toBeHidden();
  expect(await titles()).toContain("Price format");
  await change.getByRole("button", { name: "Undo change", exact: true }).click();
  await undoDialog.getByRole("button").last().click();
  await expect.poll(titles).not.toContain("Price format");
  await expect(change).toBeHidden();
});

test("Hub delegation waits for approval and returns only the reviewed result to the original chat", async ({ request }) => {
  test.setTimeout(180_000);
  async function call(machine: Name, data: object, manage = false) {
    const { url } = machines[machine];
    const endpoint = url + "/api/bots" + (manage ? "/manage" : "");
    const options = { headers: { Origin: url }, data };
    const response = manage ? await request.post(endpoint, options) : await request.patch(endpoint, options);
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  }
  const { id } = await call("home", { action: "create", bot: { name: "Sender" } });
  const { id: receiver } = await call("lab", { action: "create", bot: { name: "Reviewer", handle: "reviewer" } });
  const jobs = async (machine: Name, bot: string) => ((await (await request.get(machines[machine].url + "/api/bots")).json()).bots as BotView[]).find(b => b.id === bot)!.handoffs!;
  await call("lab", { id: receiver, action: "hub-inbox", enable: true }, true);
  await call("home", { id, action: "handoff", from: { engine: "pi", cwd: root, sessionId: "", title: "Start" }, text: "review sample privately" });
  await expect.poll(async () => (await jobs("home",id))[0]?.status, { timeout: 60_000 }).toBe("done");
  const chat = (await jobs("home",id))[0].chatId;
  await expect.poll(async () => (await (await request.get(machines.home.url + "/api/bots/machines")).json()).machines, {timeout: 30_000}).toMatchObject([{name:"lab",state:"online"}]);
  const [lab]=(await (await request.get(machines.home.url + "/api/bots/machines")).json()).machines;
  const recipients = await call("home",{id,action:"recipients",machine:lab.id},true);
  expect(recipients).toMatchObject([{id:receiver,handle:"reviewer",revision:expect.any(Number)}]);
  expect(recipients[0]).not.toHaveProperty("workspace");
  const recipient={id:receiver,machine:lab.id,revision:recipients[0].revision};
  const send = (text: string) => call("home", { id, action: "delegate", name: "lab/@reviewer", targetId: chat, recipient, text });
  const { id: key } = await send("review sample");
  expect((await send("review sample")).id).toBe(key);
  const { hub: inbox } = await call("lab", { id: receiver, action: "info" }, true);
  expect(inbox.receipts).toMatchObject([{ peer: "home", status: "pending", text: "review sample" }]);
  expect(await jobs("lab",receiver)).toHaveLength(0);
  const decide = (action: string) => call("lab", { id: receiver, action, hub: true, generation: inbox.generation, messageId: inbox.receipts[0].id }, true);
  await decide("accept");
  await expect.poll(async () => (await jobs("lab",receiver))[0]?.status, {timeout: 45_000}).toBe("done");
  const original = async () => (await jobs("home",id)).find(h => h.id === key);
  expect((await original())?.result).toBeUndefined();
  await decide("release");
  await expect.poll(original, {timeout: 25_000}).toMatchObject({status:"done",result:"Sample reviewed.",from:{sessionId:chat}});
  const cancelled = await send("review sample again");
  await call("home", {id, action:"cancel-handoff",handoffId:cancelled.id});
  expect((await call("lab", {id:receiver,action:"info"},true)).hub.receipts[0].status).toBe("declined");
});
