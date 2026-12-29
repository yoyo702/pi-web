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
  if (tools.includes("bot_work")) {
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

test("a Bot is given a project of another machine, works there, and its change is merged from its own panel", async ({ page }, info) => {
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

  await task.getByRole("button", { name: "Merge Add prices" }).click();
  await page.getByRole("button", { name: "Merge", exact: true }).click();
  await expect.poll(() => { try { return readFileSync(join(shop(), "prices.txt"), "utf8"); } catch { return null; } }, { timeout: 30_000 }).toBe("tea 3\n");
  await expect(panel.getByRole("group", { name: "Today" })).toContainText("merged");

  await panel.getByRole("button", { name: "Open Add prices" }).click();
  await expect(page.getByText("Wrote prices.txt.").first()).toBeVisible({ timeout: 90_000 });
  await page.screenshot({ path: info.outputPath("session.png") });
});
