import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { makeBot, removeBot } from "./support/bots";
import { chatAction, deleteChat } from "./support/chat-list";
import type { BotView } from "@/lib/bot-types";
import { test, expect } from "./support/test";
import { fakeCodexStreams } from "./support/chat-streams";
import { createHub, project, startMachine } from "./support/hub";

// The real API over an isolated folder (TIANFORGE_BOTS_DIR in playwright.config.ts); work is mocked, so no model runs.
const work = (id: string, title: string, more: object) => ({ id, botId: "b", chatId: "c", title, prompt: "", projectRoot: "/tmp/api", projectLabel: "api", access: "write", engine: "pi",
  cwd: "/tmp/api", sessionId: `session-${id}`, createdAt: 1, startedAt: 1, endedAt: null, status: "running", ...more });

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  // Like the server, which refuses a list without a folder.
  await page.route("**/api/models*", (route) => new URL(route.request().url()).searchParams.get("cwd") ? route.fulfill({ json: { models: {}, modelList: [{ id: "fast", name: "Fast", provider: "test" }, { id: "deep", name: "Deep", provider: "test" }] } }) : route.fulfill({ status: 403, json: { error: "Access denied" } }));
  await page.route("**/api/codex/models?*", (route) => route.fulfill({ json: { result: { data: [{ id: "codex-large", displayName: "Codex Large" }] } } }));
  await page.route("**/api/claude/chat/commands?*", (route) => route.fulfill({ json: { commands: [], models: [{ id: "opus", label: "Opus", resolved: "claude-opus-test" }] } }));
  await page.route("**/api/codex/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/claude/sessions?*", (route) => route.fulfill({ json: { sessions: [], nextCursor: null } }));
  await page.route("**/api/projects", (route) => route.request().method() === "GET" ? route.fulfill({ json: { id: "e2e", revision: 1, initialized: true, projects: [{ projectRoot: "/tmp", label: "Shared tmp" }] } }) : route.continue());
  await page.addInitScript(() => sessionStorage.setItem("tianforge-mobile-install-prompt-dismissed-v2", "1"));
});

/** The rail, which is a menu on phones. */
const rail = (page: Page, isMobile: boolean) => page.getByRole(isMobile ? "menu" : "navigation", { name: "Project workspaces" });
const openRail = async (page: Page, isMobile: boolean) => { if (isMobile) await page.getByRole("button", { name: "Switch project" }).click(); };
const fits = (locator: Locator) => locator.evaluate((element) => element.scrollWidth <= element.clientWidth);
/** Both start and end at the same place, once the panel beside them has opened. */
const level = (above: Locator, below: Locator) => expect(async () => {
  const [a, b] = await Promise.all([above.boundingBox(), below.boundingBox()]);
  expect(Math.abs(a!.x - b!.x)).toBeLessThan(2);
  expect(Math.abs(a!.x + a!.width - b!.x - b!.width)).toBeLessThan(2);
}).toPass();

test("a Bot is created on a page of its own and set up page by page", async ({ page, isMobile }, testInfo) => {
  test.setTimeout(90_000);
  // Desktop and phone share the server and its folder.
  const tag = `${Date.now()}-${testInfo.workerIndex}`, name = `Release lead ${tag}`, handle = `lead-${tag}`;
  await page.goto("/");
  await openRail(page, isMobile);
  await page.getByRole("toolbar", { name: "Project actions" }).getByRole("button", { name: "New Bot" }).click();
  const fresh = page.getByRole("main", { name: "New Bot" });
  await fresh.getByRole("button", { name: "Project lead" }).click();
  await expect(fresh.getByLabel("Name", { exact: true })).not.toHaveValue("");
  await fresh.getByLabel("Name", { exact: true }).fill(name);
  await expect(fresh.getByLabel("Handle")).toHaveValue(/^release-lead-/);
  await fresh.getByLabel("Handle").fill(handle);
  await fresh.getByLabel("Role", { exact: true }).fill("Keep both sides working together.");
  await fresh.getByLabel("Add project", { exact: true }).selectOption({ label: "Shared tmp" });
  await fresh.getByLabel("Access to Shared tmp").selectOption("read");
  await page.screenshot({ path: testInfo.outputPath("bot-new.png") });
  // Leaving asks first.
  page.once("dialog", (dialog) => void dialog.dismiss());
  await fresh.getByRole("button", { name: "Back" }).click();
  await fresh.getByRole("button", { name: "Create Bot" }).click();
  await expect(fresh).toHaveCount(0);
  // It opens in an empty chat, with its panel beside it on desktop.
  await expect(page.getByRole("region", { name: `${name} panel` })).toBeVisible({ visible: !isMobile, timeout: 20_000 });
  const read = async (): Promise<BotView> => (await (await page.request.get("/api/bots")).json()).bots.find((item: { name: string }) => item.name === name);
  const { id } = await read();

  await openRail(page, isMobile);
  await rail(page, isMobile).getByRole("button", { name: `Settings of ${name}` }).click();
  const settings = page.getByRole("main", { name: `${name} settings` }), nav = settings.getByRole("navigation", { name: "Bot settings" });
  const go = async (label: string) => {
    if (isMobile) await nav.getByRole("combobox", { name: "All settings" }).selectOption({ label });
    else await nav.getByRole("button", { name: new RegExp(`^${label}`) }).click();
    await expect(settings.getByRole("heading", { level: 1, name: label })).toBeVisible();
  };
  const snapshot = async (section: string) => {
    const body = settings.locator(".bot-page-body");
    await expect.poll(() => body.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await settings.screenshot({ path: testInfo.outputPath("bot-" + section + ".png"), scale: "css" });
  };
  await page.route("**/api/skills?*", async route => {
    const response = await route.fetch();
    const { skills } = await response.json();
    await route.fulfill({ response, json: { skills: [
      ...skills.filter((skill: { workspaceLocal: boolean }) => skill.workspaceLocal),
      {name: "code-review", skillId: "a".repeat(64), description: "Review a change before merging."},
      {name: "release-notes", skillId: "b".repeat(64), description: "Write a summary of recent changes."},
    ] } });
  });
  await page.route("**/api/skills/search", route => route.fulfill({json: {results: [
    {package: "example/team@release-notes"}, {package: "example/docs@plan-release"},
  ]}}));
  await go("Skills");
  const inherit = settings.getByRole("switch", { name: "Inherit enabled skills" });
  const review = settings.getByRole("switch", { name: "code-review" });
  await expect(review).toBeDisabled();
  await inherit.click();
  await review.click();
  await expect.poll(async () => (await read()).skills).toEqual(["release-notes"]);
  const addSkill = settings.getByRole("button", { name: "Add skill", exact: true });
  await addSkill.click();
  await settings.getByRole("searchbox", { name: "Search skills.sh" }).fill("release");
  await settings.getByRole("button", { name: "Search", exact: true }).click();
  await expect(settings.getByRole("button", { name: "Already available" })).toBeDisabled();
  await expect(settings.getByRole("button", { name: "Install" })).toBeEnabled();
  await snapshot("skill-catalog");
  await settings.getByRole("button", { name: "Create", exact: true }).click();
  await settings.getByLabel("Skill name").fill("release-checklist");
  await settings.getByLabel("When to use it").fill("Check the release notes before publishing.");
  await settings.getByLabel("Instructions", { exact: true }).fill("List the changes and group them by topic.");
  await snapshot("skill-create");
  await addSkill.click();
  const checklist = settings.getByRole("switch", { name: "release-checklist" });
  await expect(checklist).toBeChecked({ timeout: 20000 });
  await expect.poll(async () => (await read()).skills).toEqual(["release-notes", "release-checklist"]);
  expect((await read()).skillRefs?.map(ref => ref.name)).toEqual(["release-notes", "release-checklist"]);
  await snapshot("skills");
  const recipient = await makeBot(page,{name:"Release recipient "+tag,skills:[]});
  try {
    await settings.getByText("Source and version",{exact:true}).first().click();
    const share=settings.getByRole("combobox",{name:/Share version/});
    await expect(share.locator('option[value="'+recipient.id+'"]')).toHaveCount(1);
    page.once("dialog",dialog=>void dialog.accept());
    await share.selectOption(recipient.id);
    await expect(settings.getByText(/Shared with @/)).toBeVisible();
    const result = (await (await page.request.get("/api/bots")).json()).bots.find((b:BotView)=>b.id===recipient.id);
    expect(result.skillLinks[0].name).toBe("release-checklist");
    await page.evaluate(()=>document.documentElement.classList.add("dark"));
    await snapshot("skills-dark");
    await page.evaluate(()=>document.documentElement.classList.remove("dark"));
  } finally { await removeBot(page,recipient.id); }
  await inherit.click();
  await expect.poll(async () => (await read()).skills).toBeUndefined();
  await checklist.click();
  await expect(checklist).not.toBeChecked({ timeout: 15000 });
  await checklist.click();
  await expect(checklist).toBeChecked({ timeout: 15000 });
  await addSkill.click();
  await settings.getByRole("button", { name: "Import SKILL.md" }).click();
  await settings.locator('input[accept=".md"]').setInputFiles({name:"SKILL.md",mimeType:"text/markdown",
    buffer: Buffer.from("---\nname: sprint-digest\ndescription: Report progress\n---\nSummarize open tasks.")});
  await addSkill.click();
  await expect(settings.getByRole("switch", { name: "sprint-digest" })).toBeChecked({ timeout: 20000 });
  page.once("dialog", dialog => void dialog.accept());
  await settings.getByRole("button", {name: "Remove sprint-digest"}).click();
  await expect(settings.getByRole("switch", { name: "sprint-digest" })).toHaveCount(0, { timeout: 15000 });
  await addSkill.click();
  await settings.getByRole("button", { name: "Import SKILL.md" }).click();
  const directory = testInfo.outputPath("release-rules");
  mkdirSync(join(directory, "references"), { recursive: true });
  writeFileSync(join(directory, "SKILL.md"), "---\nname: release-rules\ndescription: Verify a package\n---\nRead references/rules.md");
  writeFileSync(join(directory, "references", "rules.md"), tag);
  await settings.locator("input[webkitdirectory]").setInputFiles(directory);
  await expect(settings.getByText("references/rules.md", { exact: true })).toBeVisible();
  await addSkill.click();
  await expect(settings.getByRole("switch", { name: "release-rules" })).toBeChecked({ timeout: 15000 });
  expect(readFileSync(join((await read()).workspace, ".pi", "skills", "release-rules", "references", "rules.md"), "utf8")).toBe(tag);
  await go("Identity");
  await go("Skills");
  await expect(checklist).toBeChecked({ timeout: 15000 });
  await expect(settings.getByRole("switch", { name: "sprint-digest" })).toHaveCount(0);
  await go("MCP tools");
  await expect(settings.getByText("No MCP tools available")).toBeVisible();
  await snapshot("mcp");
  for (const [language,label] of [["zh","添加服务器"],["ja","サーバーを追加"],["en","Add server"]]) {
    await page.evaluate(language=>{
      localStorage.setItem("pi-web:ui-language",language);
      window.dispatchEvent(new Event("storage"));
    },language);
    await expect(page.getByRole("button",{name:label,exact:true})).toBeVisible();
    if (language!=="en") await page.locator(".bot-page-body").screenshot({path:testInfo.outputPath("bot-mcp-"+language+".png"),scale:"css"});
  }
  const fixture = testInfo.outputPath("stdio.cjs");
  writeFileSync(fixture,`require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
    const {id,method}=JSON.parse(line);
    if (id) console.log(JSON.stringify({jsonrpc:"2.0",id,result:method==="tools/list"?{tools:[{name:"lookup",description:"Search docs",inputSchema:{type:"object",properties:{topic:{type:"string"}}}}]}:{}}));
  })`);
  const serverName="docs-"+tag;
  await settings.getByRole("button",{name:"Add server"}).click();
  await settings.getByRole("button",{name:"Streamable HTTP"}).click();
  await settings.locator('input[type="url"]').fill("https://example.com/mcp");
  await settings.getByRole("switch",{name:"OAuth client credentials"}).click();
  await expect(settings.locator('input[type="password"]')).toBeVisible();
  await settings.getByRole("button",{name:"stdio"}).click();
  await settings.getByLabel("Server name").fill(serverName);
  await settings.getByLabel("Executable").fill(process.execPath);
  await settings.getByLabel("Arguments, one per line").fill(fixture);
  await settings.getByRole("button",{name:"Test connection"}).click();
  await expect(settings.getByText("Connection verified · lookup")).toBeVisible();
  await snapshot("mcp-verified");
  await settings.getByRole("button",{name:"Save",exact:true}).click();
  const tool=settings.getByRole("switch",{name:serverName+"/lookup"});
  await expect(tool).not.toBeChecked();
  await tool.click();
  await expect.poll(async()=>(await read()).mcp).toEqual([serverName+"/lookup"]);
  await expect(settings.getByText("Search docs")).toBeVisible();
  await settings.getByText("lookup · Tool inputs").click();
  await expect(settings.locator(".bot-request pre").filter({hasText:"topic"})).toBeVisible();
  await snapshot("mcp-connected");
  page.once("dialog",dialog=>void dialog.accept());
  await settings.getByRole("button",{name:"Always allow",exact:true}).click();
  await settings.getByRole("button",{name:"Ask each time",exact:true}).click();
  await expect(settings.getByRole("button",{name:"Always allow",exact:true})).toBeVisible();
  page.once("dialog",dialog=>void dialog.accept());
  await settings.getByRole("button",{name:"Disconnect"}).click();
  await expect(settings.getByText("No MCP tools available")).toBeVisible();
  await expect.poll(async()=>(await read()).mcp).toEqual([]);
  await go("Permissions");
  await snapshot("permissions");
  const delegate = settings.getByRole("switch", { name: "Delegate to another Bot" });
  await delegate.click();
  await expect(delegate).not.toBeChecked();
  await expect.poll(async () => (await read()).disabledTools).toContain("bot_delegate");
  await delegate.click();
  await expect(delegate).toBeChecked();
  await expect.poll(async () => (await read()).disabledTools).toEqual([]);
  await go("Import & export");
  const chats = settings.getByRole("checkbox", {name: "Recent chats"});
  await chats.check();
  expect((await chats.boundingBox())?.width).toBe(16);
  await snapshot("transfer");
  const download = page.waitForEvent("download");
  await settings.getByRole("button", { name: "Download JSON" }).click();
  const file = testInfo.outputPath("settings.json");
  await (await download).saveAs(file);
  const chooser = page.waitForEvent("filechooser");
  await settings.getByRole("button", { name: "Choose file" }).click();
  await (await chooser).setFiles(file);
  await expect(settings.getByText(/Name taken. New name/)).toBeVisible();
  await expect(settings.getByRole("button", { name: "Import as new Bot" })).toBeEnabled();
  await go("Channels");
  const hubInbox = settings.getByRole("switch", { name: "Hub inbox" });
  await hubInbox.click();
  await expect(hubInbox).toBeChecked();
  await snapshot("channels");
  await settings.getByRole("switch", { name: "Webhook" }).click();
  const key = await settings.locator(".bot-hook-secret code").innerText();
  const hook = (msg: string) => page.request.post("/api/bot-webhook", { headers: { authorization: "Bearer " + key }, data: { bot: id, id: "one", text: msg } });
  expect((await hook("Review this")).ok()).toBeTruthy();
  expect((await hook("Review this")).ok()).toBeTruthy();
  expect((await hook("Different")).status()).toBe(409);
  await settings.getByRole("button", { name: "Refresh inbox" }).click();
  await expect(settings.getByText("one · pending")).toHaveCount(1);
  await settings.getByText("one · pending").click();
  await settings.getByRole("button", { name: "Decline" }).click();
  await expect(settings.getByText("one · declined")).toBeVisible();
  await go("Identity");
  await expect(settings.getByRole("heading", { level: 1, name: "Identity" })).toBeVisible();

  // Agent, model and effort are one control; what is chosen is saved at once.
  await go("Agent");
  await settings.getByRole("button", { name: /^Agent of the Bot: Pi/ }).click();
  const picker = page.getByRole("dialog", { name: "Agent of the Bot" });
  await expect(picker.getByRole("option", { name: "Deep" })).toBeVisible();
  await picker.getByRole("tab", { name: "Claude" }).click();
  await picker.getByRole("option", { name: /^Opus/ }).click();
  await picker.getByRole("radio", { name: "High", exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath("bot-agent.png") });
  await page.keyboard.press("Escape");
  await expect(settings.getByRole("button", { name: "Agent of the Bot: Claude, Opus, High" })).toBeVisible();
  await expect.poll(async () => (await read()).agent).toEqual({ engine: "claude", model: { provider: "", modelId: "opus" }, effort: "high" });

  // Code, documents and reviews each go to an agent and model of their own.
  await go("Kinds of work");
  const give = async (kind: string, tab: string, option: string) => {
    await settings.getByRole("button", { name: new RegExp(`^Who does ${kind}`) }).click();
    const choice = page.getByRole("dialog", { name: `Who does ${kind}` });
    await choice.getByRole("tab", { name: tab }).click();
    await choice.getByRole("option", { name: option }).click();
    await page.keyboard.press("Escape");
    await expect(choice).toHaveCount(0);
  };
  await give("写文档", "Pi", "Fast");
  await give("代码审查", "Codex", "Codex Large");
  await settings.getByRole("button", { name: "Add a kind" }).click();
  await settings.getByLabel("Name of New kind").fill("Tests");
  await settings.getByLabel("Name of New kind").press("Enter");
  await settings.getByLabel("When to use Tests").fill("Only tests are missing");
  await settings.getByLabel("When to use Tests").press("Enter");
  await expect.poll(async () => (await read()).workers.map(({ name: kind, use, engine, model }) => [kind, engine, model?.modelId ?? null, kind === "Tests" ? use : ""])).toEqual([
    ["写代码", "pi", null, ""], ["写文档", "pi", "fast", ""], ["代码审查", "codex", "codex-large", ""], ["Tests", "pi", null, "Only tests are missing"]]);

  await go("Projects");
  const policy = settings.getByLabel("Merge policy for Shared tmp");
  await expect(policy).toHaveCount(0);
  await settings.getByLabel("Access to Shared tmp").selectOption("worktree");
  await expect(policy).toHaveValue("manual");
  await expect(policy.locator('option[value="review"]')).toHaveJSProperty("disabled", true);
  await settings.getByText("Checks and services").click();
  await settings.getByLabel("Checks of Shared tmp").fill("npm run typecheck\nnpm test");
  await settings.getByLabel("Checks of Shared tmp").blur();
  await expect(policy.locator('option[value="review"]')).toHaveJSProperty("disabled", false);
  await policy.selectOption("review");
  await expect.poll(async () => (await read()).grants[0].autoMerge).toBe("review");
  await expect(policy).toHaveValue("review");
  await policy.selectOption("checks");
  await expect.poll(async () => (await read()).grants[0].autoMerge).toBe("checks");
  await expect(policy).toHaveValue("checks");
  await expect.poll(() => settings.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await settings.getByLabel("Access to Shared tmp").selectOption("read");
  await expect(policy).toHaveCount(0);
  expect((await read()).grants[0].autoMerge).toBeUndefined();
  await settings.getByRole("button", { name: "Add service" }).click();
  await settings.getByLabel("New service name").fill("api");
  await settings.getByLabel("New service command").fill("npm start");
  await settings.getByLabel("New service address").fill("http://127.0.0.1:4000");
  await settings.getByRole("button", { name: "Add this service" }).click();
  await expect.poll(async () => (await read()).grants).toMatchObject([{ projectRoot: "/tmp", access: "read", checks: ["npm run typecheck", "npm test"], services: [{ name: "api", command: "npm start", url: "http://127.0.0.1:4000" }] }]);

  await go("Memory");
  await settings.getByRole("button", { name: "Note something" }).click();
  await settings.getByLabel("Title",{exact:true}).fill("Release notes are in Chinese");
  await settings.getByLabel("One-line summary").fill("Release format");
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await settings.getByText("Release notes are in Chinese",{exact:true}).click();
  await settings.getByRole("button", { name: "Edit" }).click();
  await settings.getByLabel("Details").fill("One section per project");
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await read()).memories.map((memory) => [memory.title, memory.body])).toEqual([["Release notes are in Chinese", "One section per project"]]);

  const query = settings.getByRole("searchbox",{name:"Search memories"});
  await query.fill("missing-note");
  await expect(settings.getByText("No matching memories")).toBeVisible();
  await query.fill("Release format");
  await settings.getByText("Release notes are in Chinese",{exact:true}).click();
  await expect(settings.getByText("Release format",{exact:true})).toBeVisible();
  await expect(settings.getByText("0 verified · 0 outdated · 1 unchecked")).toBeVisible();
  await expect(settings.getByRole("heading",{name:"1 of 300 entries"})).toBeVisible();
  await snapshot("memory-index");
  const shared = "Shared memory "+tag;
  await settings.getByRole("button",{name:"Add shared memory"}).click();
  await settings.getByLabel("Shared title",{exact:true}).fill(shared);
  const sharedSave=settings.getByRole("button",{name:"Save",exact:true});
  await expect(sharedSave).toBeDisabled();
  await settings.getByLabel("Shared memory",{exact:true}).fill("Reusable notes");
  page.once("dialog",dialog=>void dialog.accept());
  await sharedSave.click();
  const sharedEntry=settings.locator("details.bot-request").filter({hasText:shared});
  await sharedEntry.locator("summary").click();
  await expect(sharedEntry).toContainText("Reusable notes");
  const removeNote = sharedEntry.getByRole("button", { name: "Remove", exact: true });
  page.once("dialog", () => {});
  await removeNote.click();
  const removeDialog = page.getByRole("alertdialog", { name: "Remove shared memory?" });
  await expect(removeDialog).toContainText(shared);
  await removeDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(removeDialog).toBeHidden();
  await expect(sharedEntry).toBeVisible();
  page.once("dialog", () => {});
  await removeNote.click();
  await removeDialog.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(sharedEntry).toHaveCount(0);
  await go("Schedules");
  await settings.getByRole("button", { name: "New schedule" }).click();
  await settings.getByLabel("Schedule title").fill("Morning check");
  await settings.getByLabel("Schedule message").fill("Look at both projects");
  await settings.getByLabel("Repeat").selectOption("weekly");
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await expect(settings.getByRole("switch", { name: "Morning check on" })).toHaveAttribute("aria-checked", "true");
  expect(Date.parse((await read()).schedules[0].nextAt!)).toBeGreaterThan(Date.now());

  await go("Notifications");
  await settings.getByRole("switch", { name: "When a job is done" }).click();
  await expect.poll(async () => (await read()).notify).toEqual({ waiting: true, done: false });
  await go("Limits");
  const reviewInterval = settings.getByLabel("Progress review interval");
  await expect(reviewInterval).toHaveValue("30");
  await reviewInterval.fill("12");
  await reviewInterval.press("Enter");
  await expect.poll(async () => (await read()).limits.reviewMinutes).toBe(12);
  await settings.getByLabel("Work at once").fill("999");
  await settings.getByLabel("Work at once").press("Enter");
  await expect(settings.getByLabel("Work at once")).not.toHaveValue("999");

  for (const label of ["Identity", "Agent", "Kinds of work", "Projects", "Memory", "Schedules", "Notifications", "Limits", "Pause and delete"]) {
    await go(label);
    expect(await fits(settings.locator(".bot-page-scroll")), label).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`bot-page-${label}.png`) });
  }

  // A half-written role is not lost without asking.
  await go("Identity");
  await settings.getByLabel("Role", { exact: true }).fill("Changed");
  page.once("dialog", (dialog) => void dialog.dismiss());
  await settings.getByRole("button", { name: "Back to chat" }).click();
  await expect(settings.getByLabel("Role", { exact: true })).toHaveValue("Changed");
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await read()).role).toBe("Changed");
  // A handle belongs to one Bot.
  const other = await makeBot(page, { name: `Other ${tag}`, handle: `other-${tag}` });
  await settings.getByLabel("Handle").fill(other.handle);
  await settings.getByLabel("Handle").press("Enter");
  await expect(settings.getByRole("alert")).toBeVisible();
  await expect(settings.getByLabel("Handle")).toHaveValue(handle);
  await removeBot(page, other.id);

  await go("Pause and delete");
  page.once("dialog", (dialog) => void dialog.accept());
  await settings.getByRole("button", { name: "Delete…" }).click();
  await expect(settings).toHaveCount(0);
  expect(await read()).toBeUndefined();
  await removeBot(page, id);
});

test("on a phone the bottom buttons of a Bot open its chats, files and tasks", async ({ page, isMobile }, testInfo) => {
  test.skip(!isMobile, "The phone's bottom navigation");
  const name = `Pocket ${Date.now()}`, bot = await makeBot(page, { name });
  let works = [work("ask", "Install the client", { status: "waiting_user", ask: { id: "7", text: "Command: npm install left-pad", answerable: true } })];
  await page.route("**/api/bots", (route) => route.fulfill({ json: { bots: [{ ...bot, works }] } }));
  try {
    await page.goto("/");
    await openRail(page, true);
    await rail(page, true).getByRole("region", { name: "Bots" }).getByRole("button", { name: new RegExp(`^${name}\\.`) }).click();
    const nav = page.getByRole("navigation", { name: "Mobile navigation" }), button = (label: string) => nav.getByRole("button", { name: label });
    await expect(nav.getByRole("button")).toHaveCount(4);
    await expect(button("Workspace")).toHaveAttribute("aria-pressed", "true");
    await expect(nav.getByLabel("Something waits for you")).toBeVisible();
    // It stands below the message box, not over it.
    const box = (await page.locator(".composer-box:visible").boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual((await nav.boundingBox())!.y);
    await page.screenshot({ path: testInfo.outputPath("bot-nav.png") });

    await button("Tasks").tap();
    await expect(page.locator(".bot-side")).toContainText("Install the client");
    await expect(button("Tasks")).toHaveAttribute("aria-pressed", "true");
    await page.screenshot({ path: testInfo.outputPath("bot-nav-tasks.png") });
    await button("Tasks").tap();
    await expect(page.locator(".bot-side")).not.toBeInViewport();

    const column = page.locator(".sidebar-container");
    await button("Chats").tap();
    await expect(column.locator(".bot-chats-who")).toBeInViewport();
    await expect(button("Chats")).toHaveAttribute("aria-pressed", "true");
    await button("Files").tap();
    await expect(column.getByText("inbox", { exact: true })).toBeInViewport();
    await button("Workspace").tap();
    await expect(page.locator(".composer-box:visible")).toBeInViewport();
    works = [];
  } finally { await removeBot(page, bot.id); }
});

test("a Bot can opt into Git and browse a worktree without moving its chats", async ({ page, isMobile }) => {
  test.skip(isMobile, "Desktop worktree picker");
  test.setTimeout(90_000);
  const name = `Notebook ${Date.now()}`;
  const bot = await makeBot(page, { name });
  const cwd = bot.workspace;
  try {
    await page.goto("/");
    await rail(page, false).getByRole("region", { name: "Bots" }).getByRole("button", { name: new RegExp(`^${name}`) }).click();
    const column = page.locator(".sidebar-container");
    const initialize = column.getByRole("button", { name: "Initialize Git" });
    const cancelled = new Promise<void>((resolve) => page.once("dialog", async (dialog) => { await dialog.dismiss(); resolve(); }));
    await initialize.click();
    await cancelled;
    expect(existsSync(join(cwd, ".git"))).toBe(false);
    expect((await page.request.post("/api/git/init", { data: { cwd }, headers: { Origin: "https://example.com" } })).status()).toBe(403);
    page.once("dialog", (dialog) => { expect(dialog.message()).toContain(cwd); void dialog.accept(); });
    await initialize.click();
    const picker = column.getByTitle(/^Switch worktree:/);
    await expect(picker).toBeVisible();
    await column.getByRole("button", { name: "Open Git Review" }).click();
    await column.getByRole("button", { name: "Close Git Review" }).click({ timeout: 8000 });
    expect((await page.request.post("/api/git/init", { data: { cwd } })).status()).toBe(409);
    await picker.click();
    await expect(column.getByText(/Make the first commit/)).toBeVisible();
    await picker.click();
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    writeFileSync(join(cwd, "draft.md"), "draft");
    git("add", "draft.md");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "First");
    await column.getByTitle("Refresh explorer").click();
    await picker.click();
    await column.getByText("New worktree…").click({ timeout: 10_000 });
    await column.getByPlaceholder("branch name").fill("review");
    await column.getByPlaceholder("branch name").press("Enter");
    await expect(picker).toHaveText(/review/);
    await expect(column.locator(".bot-chats-who")).toContainText(name);
    await expect(column.getByRole("button", { name: `Copy Bot folder: ${cwd}` })).toHaveAttribute("title", `Copy folder path: ${cwd}`);
    await expect(column.getByText("draft.md", { exact: true })).toBeVisible();
    await expect(column.getByText("inbox", { exact: true })).toHaveCount(0);
    await picker.click();
    await column.locator(".wt-row").getByText(git("branch", "--show-current"), { exact: true }).first().click({ timeout: 8000 });
    await expect(column.getByText("inbox", { exact: true })).toBeVisible();
  } finally { await removeBot(page, bot.id); }
});

test("a Bot keeps work on one line when only a task is running", async ({ page, isMobile }, testInfo) => {
  const name = `Monitor ${Date.now()}-${testInfo.workerIndex}`;
  const bot = await makeBot(page, { name });
  try {
    const title = "Review the refund flow and verify the integration checks for all supported payment providers";
    const task = work("run", title, { startedAt: Date.now() - 5_400_000, runAt: Date.now() - 1_800_000, watchFrom: Date.now() - 1_800_000,
      inspection: { at: Date.now() - 300_000, count: 1, reason: "late", interval: 25, elapsedMinutes: 25 },
      assessment: { at: Date.now() - 300_000, text: "Integration checks are running." },
      ...(isMobile && { machine: { id: "lab", name: "Lab", offline: true }, dispatched: true }),
      quietSince: Date.now() - 1_200_000, prompt: "Check all providers." });
    await page.route("**/api/bots", route => route.fulfill({ json: { bots: [{ ...bot, works: [task] }] } }));
    await page.route("**/api/bots/chats?*", route => route.fulfill({ json: { chats: [] } }));
    await page.goto("/");
    await openRail(page, isMobile);
    await rail(page, isMobile).getByRole("region", { name: "Bots" }).getByRole("button", { name: new RegExp(`^${name}`) }).click();
    const progress = page.locator(".bot-progress");
    await expect(progress.getByText(title)).toBeVisible();
    await expect(progress.getByRole("timer")).toBeInViewport();
    await expect(progress.getByRole("timer")).toHaveText(/^30:\d{2}$/);
    await expect(progress.getByRole("timer")).toHaveAttribute("title","Elapsed this run");
    expect(await progress.evaluate(el => el.clientHeight)).toBeLessThanOrEqual(36);
    expect(await fits(progress)).toBe(true);
    const review = progress.locator(".bot-next-review");
    await expect(review).toBeInViewport();
    await expect(review).toHaveText(/^Check in 24:\d{2}$/);
    if (isMobile) {
      for (const name of [/No updates since/, "Lab is offline", "Other chat"])
        await expect(progress.getByRole("img", { name })).toBeInViewport();
    }
    const before = await review.innerText();
    await expect(review).not.toHaveText(before);
    expect(await fits(review)).toBe(true);
    expect(await progress.locator(".bot-task-line strong").evaluate(el => el.clientWidth)).toBeGreaterThan(50);
    await progress.screenshot({ path: testInfo.outputPath("bot-one-line.png") });
    await progress.getByText(title).click();
    await expect(progress).toContainText("Check all providers.");
    await expect(progress).toContainText("No updates since");
    await progress.getByText(title).click();
    await progress.getByRole("button", { name: "Tasks · 1 running" }).click();
    const tasks = page.locator(".bot-side").getByRole("group", { name: "Working" });
    await expect(tasks).toContainText(title);
    await expect(tasks.locator(".bot-next-review")).toHaveText(/^Check in 24:\d{2}$/);
    await expect(tasks.locator(".bot-next-review")).toBeInViewport();
    await tasks.getByText(title).click();
    await expect(tasks).toContainText("Progress review · Integration checks are running.");
    await page.route("**/api/bots/evidence?*", route => route.fulfill({json:[
      {at: Date.now()-600000, finding:"Earlier progress", correction:"steered", files:[]}
    ]}));
    await tasks.locator(".bot-history > summary").click();
    await tasks.locator(".bot-history details > summary").click();
    await expect(tasks).toContainText("Earlier progress");
    await expect(tasks).toContainText("Correction sent to the active turn");
  } finally { await removeBot(page, bot.id); }
});

test("a Bot keeps work and memory in its panel and uses the workspace Explorer", async ({ page, isMobile }, testInfo) => {
  test.setTimeout(90_000);
  const name = `Shop lead ${Date.now()}-${testInfo.workerIndex}`;
  const bot = await makeBot(page, { name, role: "Lead." });
  const works = [
    work("run", "Look around", { status: "running", access: "read", prompt: "List the routes for **orders**.", startedAt: Date.now() - 65_000 }),
    work("change", "Add the refund field to the order API", { autoMerge:"review", result: "Adds **refund amounts** to orders.", status: "done", endedAt: Date.now(), worktree: { path: "/tmp/wt", branch: "bot/x", base: "main", baseSha: "a", repoRoot: "/tmp/api" }, change: { files: 3, added: 20, removed: 4 }, checks: [{ command: "npm run typecheck", ok: true, seconds: 3 }, { command: "npm test", ok: false, seconds: 9, output: "1 test failed: refund" }], skippedChecks: ["npm run integration"] }),
    work("ask", "Install the client", { status: "waiting_user", engine: "codex", ask: { id: "7", text: "Command: npm install left-pad", answerable: true } }),
    work("fine", "Read the docs", { status: "done", endedAt: 2, retrospective: {at:2, text:"Verify the correct branch first."} }),
    work("auth", "Audit refund", { status: "failed", engine: "codex", access: "read", machine: { id: "lab-1", name: "Lab" }, endedAt: Date.now(), error: "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, request id: example" }),
    work("blocked", "Check prerequisites", { status:"failed", endedAt:Date.now(), error:"它要等的活 w-12345678 没有完成", issue:{code:"dependencyFailed",params:{workId:"w-12345678"}} }),
    work("broken", "Update the page", { machine:{ id:"lab-1", name:"Lab" }, change:{files:0,added:0,removed:0}, status: "failed", endedAt: Date.now(), error: "The model request failed", worktree: { path: "/tmp/wt2", branch: "bot/y", base: "main", baseSha: "a", repoRoot: "/tmp/api" } }),
  ];
  const preview = { name: "Preview", command: "npm run preview", url: "http://localhost:4050" };
  let running = false;
  const actions: unknown[] = [];
  await page.route("**/api/bots", async (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      actions.push(body);
      if (body.action === "merge-work") return route.fulfill({ status: 409, json: { error: "main has uncommitted changes" } });
      if (body.action === "start-service") running = true;
      if (body.action === "stop-service") running = false;
      if (body.action === "answer-work") {
        Object.assign(works.find(item => item.id === "ask")!, { status: "checking", startedAt: Date.now() - 3_600_000, ask: undefined, reportPending: true });
        Object.assign(works.find(item => item.id === "run")!, { inspecting: true, reportPending: true });
      }
      if (body.action === "hold-merge" || body.action === "resume-merge")
        Object.assign(works[1], {mergeHeld:body.action === "hold-merge"});
      if (body.action === "visibility") Object.assign(works[1], { privateChat: body.hide });
      if (body.action === "takeover") Object.assign(works[1], { takeover: "user", privateChat: false });
      if (["archive-work", "redo-work", "restore-work"].includes(body.action)) {
        Object.assign(works.find(item => item.id === body.workId)!, { archivedRun: body.action === "restore-work" ? undefined : body.endedAt });
      }
      if (body.action === "stop-work") Object.assign(works[0], { status: "stopped", endedAt: Date.now() });
    }
    return route.fulfill({ json: { bots: [{ ...bot, works,
      grants: [{ projectRoot: "/tmp/api", autoMerge:"review", checks:["npm test"], access:"write", worktree:true, services: [preview] }],
      services: running ? [{ ...preview, workId: "change", state: "ready", id: "demo" }] : [],
      memories: [{ id: "m-1", title: "Notes are in Chinese", body: "By project", updatedAt: 1 }] }] } });
  });
  // Open the source chat. A blank draft must never inherit another conversation's approvals.
  const info = { id: "c", cwd: bot.workspace, projectRoot: bot.workspace, path: bot.workspace + "/c.jsonl",
    firstMessage: "Check orders", created: "2026-02-01", modified: "2026-02-01", messageCount: 1 };
  await page.route("**/api/bots/chats?*", route => route.fulfill({ json: { chats: [{ engine: "pi", id: info.id, title: info.firstMessage, updatedAt: info.modified, state: "idle" }] } }));
  await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [info], runningSessionIds: [] } }));
  await page.route("**/api/sessions/c?*", route => route.fulfill({ json: { sessionId: info.id, filePath: info.path, info, tree: [], leafId:"a",
    context: { messages: [{ role: "user", content: info.firstMessage, timestamp: 1 }], entryIds: ["a"], thinkingLevel:"medium", model:null } } }));
  await page.route("**/api/sessions/c/state", route => route.fulfill({ json: { running: false } }));
  await page.route("**/api/agent/c", route => route.fulfill({ json: { running: false, success: true, data: [] } }));
  await page.goto("/");

  // It has a place of its own: neither a project nor a member of a group.
  const list = rail(page, isMobile), row = list.getByRole("region", { name: "Bots" }).getByRole("button", { name: new RegExp(`^${name}\\.`) });
  await openRail(page, isMobile);
  await expect(list.getByText(name)).toHaveCount(1);
  await row.click();
  const strip = page.getByRole("region", { name: `${name} state` }), panel = page.locator(".bot-side");
  await expect(strip).toContainText("1 needs you · 1 running · 1 to merge");
  await level(strip, page.locator(".composer-box:visible"));
  const jobs = strip.getByRole("list", { name: "Working" });
  await expect(jobs.getByRole("listitem")).toHaveCount(1);
  await expect(jobs).toContainText("Look around");
  await expect(jobs.locator("small")).toHaveText("api");
  await expect(jobs.locator("small")).toHaveAttribute("title", "api · Running");
  expect(await jobs.evaluate(el => el.clientHeight)).toBeLessThanOrEqual(36);
  await expect(jobs.locator('.bot-task-line > span[title="Running"]')).toHaveAttribute("style", /var\(--status-running\)/);
  const timer = jobs.getByRole("timer");
  await expect(timer).toHaveText(/^01:\d{2}$/);
  const before = await timer.innerText();
  await expect(timer).not.toHaveText(before);
  await page.screenshot({ path: testInfo.outputPath("bot-inline.png") });
  await jobs.getByText("Look around").click();
  await expect(jobs.locator(".markdown-body strong")).toHaveText("orders");
  expect(await fits(strip)).toBe(true);
  await jobs.getByText("Look around").click();
  // What waits can be answered in the chat; phones open the panel from there.
  await expect(strip).toContainText("npm install left-pad");
  if (isMobile) { await expect(panel).toBeHidden(); await strip.getByRole("button", { name: /1 needs you/ }).click(); }
  await expect(panel.getByRole("group", { name: "Waits for you" })).toContainText("Install the client");
  await expect(panel.locator('[data-state="waiting_user"] .bot-task-line > span[title="Needs you"]')).toHaveAttribute("style", /var\(--status-approval\)/);
  await expect(panel.getByRole("group", { name: "To merge" })).toContainText("3 files +20 −4");
  await expect(panel.getByRole("group", { name: "To merge" })).toContainText("✓ npm run typecheck");
  await expect(panel.getByRole("group", { name: "Working" })).toContainText("Look around");
  await expect(panel.getByRole("group", { name: "Working" }).getByRole("timer")).toHaveText(/^01:\d{2}$/);
  await expect(panel.getByRole("group", { name: "Not done" })).toContainText("The model request failed");
  await expect(panel.getByRole("group", { name: "Not done" })).toContainText("Prerequisite task w-12345678 did not complete.");
  await expect(panel).not.toContainText("它要等的活");
  // Its worktree is still there, although nothing waits to be merged.
  await expect(panel.getByRole("button", { name: "Discard Update the page" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Review changes Update the page" })).toHaveCount(0);
  await expect(panel).not.toContainText("Read the docs");
  expect(await fits(panel.locator(".bot-side-body"))).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("bot-panel.png") });

  let missing = false, checksCurrent = true, stagedOnly = false;
  await page.route("**/api/bots?id=*", route => route.fulfill({json: missing ? {missing:"broken"} : { works, checksCurrent, stagedOnly, stagedFiles: stagedOnly ? ["src/orders.ts"] : undefined, hasPrior:true, changes:[true,false], change:{files:4,added:25,removed:4}, version:"verified", result:"Refund amounts are visible on orders.\n\n## Implementation\n\n- Updated `orders.ts`\n- **Tests**", base:"main", from:"123456789", patch:"diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+refund_added\ndiff --git a/test b/test\n--- a/test\n+++ b/test\n@@ -0,0 +1 @@\n+refund_test\n", messages:[{role:"assistant",text:"Private preview"}] }}));
  const discard = panel.getByRole("button", { name: "Discard Update the page" });
  page.once("dialog", () => {});
  await discard.click();
  const discardDialog = page.getByRole("alertdialog");
  await expect(discardDialog).toContainText("4 files +25 −4");
  await expect(discardDialog).not.toContainText("It changed no files");
  await discardDialog.getByRole("button", {name:"Cancel"}).click();
  expect(actions).toEqual([]);
  missing = true;
  page.once("dialog", () => {});
  await discard.click();
  await expect(discardDialog).toContainText("No remote files will be deleted");
  await discardDialog.getByRole("button", { name: "Clear local record" }).click();
  await expect(discard).toBeEnabled();
  expect(actions.splice(0)).toEqual([{action:"forget-missing-work", id:bot.id, workId:"broken", endedAt:expect.any(Number)}]);
  missing = false;
  const task = panel.getByRole("group", { name: "To merge" });
  await task.getByRole("button", { name: /Add the refund/ }).first().click();
  const review = page.getByRole("dialog", { name: "Review changes" });
  const reviewButton = task.getByRole("button", { name: /^Review changes/ });
  const holdMerge = task.getByRole("button", { name: "Hold auto-merge" });
  await holdMerge.click();
  await task.getByRole("button", { name: "Resume auto-merge" }).click();
  await expect(holdMerge).toBeEnabled();
  expect(actions.splice(0)).toMatchObject([
    { action:"hold-merge",workId:"change",stamp:expect.any(String) },
    { action:"resume-merge",workId:"change",stamp:expect.any(String) }
  ]);
  const directMerge = task.getByRole("button", { name: /^Merge Add the refund/ });
  await expect(directMerge).toBeVisible();
  stagedOnly = true;
  await directMerge.click();
  await expect(task.getByRole("alert")).toContainText("src/orders.ts");
  await expect(directMerge).toHaveCount(0);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await reviewButton.click();
  await expect(review.getByRole("alert")).toContainText("src/orders.ts");
  await expect(review.getByRole("button", {name: "Merge into main"})).toHaveCount(0);
  await review.getByRole("button", {name: "Request changes"}).click();
  await expect(review.getByRole("textbox")).toHaveValue(/Compare the staged and working copies/);
  await review.getByRole("button", {name: "Cancel"}).click();
  stagedOnly = false;
  await review.getByRole("button", {name: "Refresh", exact:true}).click();
  await expect(review.getByRole("button", {name: "Merge into main"})).toBeEnabled();
  await review.getByRole("button", {name: "Close"}).click();
  await expect(directMerge).toBeVisible();
  expect(actions).toEqual([]);
  const reads: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/api/bots") && url.searchParams.get("work") === "change") reads.push(url.searchParams.has("diff") ? "diff" : "version");
  });
  let prompt = "";
  page.once("dialog", () => {});
  await directMerge.click();
  const quick = page.getByRole("alertdialog", { name: "Squash merge into main?" });
  await expect(quick).toContainText("bot/x → main");
  await expect(quick).toContainText("Add the refund field to the order API");
  await expect(quick).toContainText("4 files +25 −4");
  await expect(quick.getByText("refund amounts", { exact: true })).toBeVisible();
  await expect(quick).toContainText("Checks failed · npm test");
  await expect(quick.getByRole("button", { name: "Merge anyway" })).toBeVisible();
  await expect(quick).toContainText("even uncommitted ones");
  expect(await fits(quick.locator("section").first())).toBe(true);
  await quick.locator("section").first().screenshot({ path: testInfo.outputPath("quick-merge.png") });
  await quick.getByRole("button", { name: "Cancel" }).click();
  await expect(directMerge).toBeEnabled();
  await expect(review).toBeHidden();
  checksCurrent = false;
  page.once("dialog", () => {});
  await directMerge.click();
  await expect(quick).toContainText("Previous checks do not cover this version");
  await expect(quick).not.toContainText("Checks failed");
  await quick.getByRole("button", {name:"Cancel"}).click();
  checksCurrent = true;
  expect(actions).toEqual([]);
  page.once("dialog", dialog => void dialog.accept());
  await directMerge.click();
  await expect(panel.getByRole("alert")).toHaveText("main has uncommitted changes");
  expect(reads).toEqual(["version", "version", "version"]);
  expect(actions.splice(0)).toEqual([{action:"merge-work", workId:"change", id:bot.id, endedAt:expect.any(Number), version:"verified"}]);
  await reviewButton.click();
  await expect(review).toContainText("refund_added");
  await expect(review).toContainText("Bot report");
  await expect(review).toContainText("Checks on this version");
  await expect(review).toContainText("Not run · npm run integration");
  await expect(review).toContainText("Changed since feedback");
  await expect(review).toContainText("Refund amounts are visible on orders.");
  await expect(review.getByRole("heading", {name:"Implementation",level:2})).toBeVisible();
  await expect(review.locator("li code")).toHaveText("orders.ts");
  await expect(review.locator("li strong")).toHaveText("Tests");
  await expect(review).toContainText("Checks failed");
  await expect(review.getByRole("button", {name: "Merge into main"})).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("bot-delivery.png") });
  await review.getByRole("button", {name:"test", exact:true}).click();
  await expect(review).toContainText("refund_test");
  expect(actions).toEqual([]);
  await review.getByRole("button", {name: "Start", exact:true}).click();
  await expect(review.getByRole("link", {name:/Open preview/})).toHaveAttribute("href", preview.url);
  await expect(review.getByRole("button", {name:"Merge into main"})).toBeDisabled();
  await review.getByRole("button", {name:"Stop", exact:true}).click();
  await expect(review.getByRole("button", {name:"Merge into main"})).toBeEnabled();
  await review.getByRole("button", {name: "Close"}).click();
  expect(actions.splice(0)).toEqual([
    {action:"start-service", id:bot.id, projectRoot:"/tmp/api", workId:"change", name:preview.name},
    {action:"stop-service", id:bot.id, workId:"change", serviceId:"demo"},
  ]);
  await reviewButton.click();
  const delta = page.waitForRequest(r => r.url().includes("since=1"));
  await review.getByRole("button", { name: "Since feedback", exact:true }).click();
  await delta;
  await review.getByRole("button", { name: "test", exact:true }).click();
  await review.getByRole("button", { name: "Request changes" }).click();
  await expect(review.getByRole("button", { name: "Send feedback" })).toBeDisabled();
  await review.getByRole("checkbox", { name: /Attach current file/ }).check();
  await review.getByRole("spinbutton").fill("1");
  await review.getByRole("textbox").fill("Test rounding");
  await review.getByRole("button", { name: "Add comment", exact: true }).click();
  await review.getByRole("button", { name: /^a\s*Changed since feedback/i }).click();
  await review.getByRole("button", { name: "Add comment 1" }).first().click();
  await expect(review.getByRole("spinbutton")).toHaveValue("1");
  await review.getByRole("textbox").fill("Keep this line");
  await review.getByRole("button", { name: "Send feedback" }).click();
  await expect(review).toBeHidden();
  expect(actions.splice(0)).toEqual([{ action:"request-changes", id:bot.id, workId:"change", endedAt:expect.any(Number), version:"verified", text:"test:1\nTest rounding\n\na:-1\nKeep this line" }]);
  await task.getByText("Bot only").click();
  await task.getByText("Read session").click();
  await expect(task).toContainText("Private preview");
  await task.getByText("Close", { exact: true }).click();
  await task.getByText("Show in project").click();
  await expect(task.getByText("Bot only")).toBeVisible();
  page.once("dialog", dialog => void dialog.accept());
  await task.getByText("Take over", { exact: true }).click();
  await expect(task).toContainText("Taken over");
  expect(actions.splice(0).map(a => (a as {action:string}).action)).toEqual(["visibility","visibility","takeover"]);
  await expect(panel).toContainText("Check Codex sign-in or API settings on Lab");
  await expect(panel).not.toContainText("request id: example");
  await panel.getByText("Audit refund", { exact: true }).click();
  await expect(panel).toContainText("request id: example");
  await expect(panel.getByRole("button", { name: "Move to history Update the page" })).toHaveCount(0);
  await panel.getByRole("button", { name: "Move to history Audit refund" }).click();
  await expect(panel).not.toContainText("Audit refund");
  await panel.getByText("Work history").click();
  await panel.getByRole("group", { name: "Archived failures" }).getByRole("button", { name: "Restore Audit refund" }).click();
  await expect(panel.getByRole("group", { name: "Not done" })).toContainText("Audit refund");
  await panel.getByText("Work history").click();
  page.once("dialog", async dialog => { prompt = dialog.message(); await dialog.dismiss(); });
  await panel.getByRole("button", { name: "Retry Audit refund" }).click();
  expect(prompt).toContain("Check Codex sign-in or API settings on Lab");
  expect(actions.splice(0).map(a => (a as {action:string}).action)).toEqual(["archive-work","restore-work"]);
  page.once("dialog", dialog => void dialog.accept());
  await panel.getByRole("button", { name: "Retry Audit refund" }).click();
  await expect(panel).not.toContainText("Audit refund");
  expect(actions.splice(0)).toEqual([{ action: "redo-work", workId: "auth", id: bot.id, endedAt: expect.any(Number) }]);
  await panel.getByText("Work history").click();
  await panel.getByPlaceholder("Title, project, source chat, result").fill("Read the docs");
  await expect(panel).toContainText("Read the docs");
  await expect(panel).not.toContainText("Look around");
  await panel.getByRole("button", { name: "Clear", exact: true }).click();
  await panel.getByText("Work history").click();
  await panel.getByText("✕ npm test").click();
  await expect(panel).toContainText("1 test failed: refund");
  await panel.getByRole("button", { name: "Show 1 earlier" }).click();
  await expect(panel).toContainText("Read the docs");
  await panel.getByText("Read the docs", {exact:true}).click();
  await expect(panel).toContainText("Retrospective · Verify the correct branch first.");
  await panel.getByRole("button", { name: "Allow for Install the client" }).click();
  await expect(panel).not.toContainText("npm install left-pad");
  const inline = page.locator(".bot-progress");
  await expect(inline).toContainText("2 running");
  await expect(inline).toContainText("Checking progress");
  await expect(inline).toContainText("Progress check queued");
  await expect(inline.locator("li")).toHaveCount(2);
  await expect(inline.locator("li").last()).toContainText("Checking");
  await expect(inline.locator('[role="timer"]').last()).toHaveText(/^1:00:\d{2}$/);
  const switchLanguage = async (language: string) => page.evaluate(value => {
    localStorage.setItem("pi-web:ui-language", value);
    window.dispatchEvent(new Event("storage"));
  }, language);
  await switchLanguage("zh");
  await expect(panel.getByRole("tab", { name: /任务/ })).toBeVisible();
  await expect(inline).toContainText("2 项运行中");
  await expect(inline).toContainText("主 Agent 核查中");
  page.once("dialog", () => {});
  await panel.getByRole("button", { name: "停止 Look around" }).click();
  const stopDialog = page.getByRole("alertdialog");
  await expect(stopDialog).toContainText("确定停止任务“Look around”吗？");
  await stopDialog.getByRole("button", { name: "取消" }).click();
  await switchLanguage("ja");
  await expect(panel.getByRole("group", { name: "作業中" })).toContainText("Look around");
  await expect(inline).toContainText("チェック中");
  await expect(inline).toContainText("進捗確認中");
  await switchLanguage("en");
  const stopWork = panel.getByRole("button", { name: "Stop Look around" });
  page.once("dialog", async dialog => { prompt = dialog.message(); await dialog.dismiss(); });
  await stopWork.click();
  expect(prompt).toBe("Stop the task “Look around”?");
  await expect(stopWork).toBeEnabled();
  await expect(panel.getByRole("group", { name: "Working" })).toContainText("Look around");
  expect(actions).toHaveLength(1); // Only the earlier approval.
  page.once("dialog", dialog => void dialog.accept());
  await stopWork.click();
  await expect(stopWork).toHaveCount(0);
  await expect(inline).not.toContainText("Look around");
  await expect(inline).toContainText("Install the client");
  await reviewButton.click();
  await review.getByRole("button", { name: "Merge into main" }).click();
  await expect(review.getByRole("alert")).toHaveText("main has uncommitted changes");
  await expect(review.getByRole("button", { name: "Merge into main" })).toBeDisabled();
  await review.getByRole("button", { name: "Close" }).click();
  expect(actions).toEqual([{ action: "answer-work", id: bot.id, workId: "ask", askId: "7", allow: true }, { action: "stop-work", id: bot.id, workId: "run" }, { action: "merge-work", version:"verified", id: bot.id, workId: "change", endedAt: expect.any(Number) }]);

  await panel.getByRole("tab", { name: "Memory 1" }).click();
  await panel.getByText("Notes are in Chinese").click();
  await expect(panel.getByText("By project")).toBeVisible();
  await expect(panel.getByRole("tab", { name: "Files" })).toHaveCount(0);
  await page.getByRole("button", { name: "Hide Bot panel" }).click();
  await expect(panel).toBeHidden();

  // The folder stays out of the project catalog, but has a full Explorer.
  await openRail(page, isMobile);
  await expect(row).toHaveAttribute("aria-current", "page");
  await expect(list.getByText("workspace", { exact: true })).toHaveCount(0);
  expect(JSON.stringify((await (await page.request.get("/api/projects")).json()).projects)).not.toContain(bot.workspace);
  if (isMobile) { await page.keyboard.press("Escape"); await page.getByRole("button", { name: "Show sidebar" }).click(); }
  const column = page.locator(".sidebar-container");
  await expect(column.getByRole("button", { name: `Copy Bot folder: ${bot.workspace}` })).toBeVisible();
  await expect(column.locator(".bot-chats")).toContainText(`@${bot.handle}`);
  await expect(column.getByRole("button", { name: "New chat" })).toBeVisible();
  if (isMobile) {
    const modules = column.getByRole("navigation", { name: "Sidebar modules" });
    await modules.getByRole("button", { name: "Files" }).click();
    await expect(column.getByRole("combobox", { name: "Search files" })).toBeVisible();
    await modules.getByRole("button", { name: "Chats" }).click();
    await expect(column.getByRole("button", { name: "New chat" })).toBeVisible();
    await modules.getByRole("button", { name: "Files" }).click();
  } else {
    await expect(column.getByRole("separator", { name: "Resize Chats and Explorer" })).toBeVisible();
  }
  await expect(column.getByText("Explorer", { exact: true })).toBeVisible();
  for (const entry of ["inbox", "notes", "tmp"]) await expect(column.getByText(entry, { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("bot-column.png") });
  await column.getByText("notes", { exact: true }).click();
  await column.getByRole("button", { name: "New file", exact: true }).click();
  const field = column.getByLabel("Explorer item name");
  await field.fill("notes.md");
  const created = page.waitForResponse((response) => response.url().endsWith("/api/workspace-files") && response.request().method() === "POST");
  await field.press("Enter");
  const response = await created;
  expect(response.request().postDataJSON()).toMatchObject({ cwd: bot.workspace, name: "notes.md", path: "notes" });
  expect(response.ok()).toBeTruthy();
  await expect(page.getByText("notes.md", { exact: true }).last()).toBeVisible();
  await removeBot(page, bot.id);
});

test("projects of other machines are chosen by machine, and their work says when it cannot be reached", async ({ page, isMobile }, testInfo) => {
  test.setTimeout(90_000);
  test.skip(isMobile, "the same page and panel");
  const name = `Far lead ${Date.now()}-${testInfo.workerIndex}`, bot = await makeBot(page, { name });
  const lab = { id: "lab-1", name: "lab" }, far = { projectRoot: "/srv/shop", projectLabel: "lab/shop", machine: { ...lab, offline: true } };
  const works = [work("wait", "Add prices", { ...far, status: "queued", sessionId: null, startedAt: null }), work("away", "Check the shop", { ...far, status: "done", endedAt: Date.now(), dispatched: true })];
  let grants: object[] = [];
  await page.route("**/api/bots/machines", (route) => route.fulfill({ json: { machines: [{ ...lab, state: "online", projects: [{ projectRoot: "/srv/shop", label: "shop" }] }, { id: "old-1", name: "old", state: "too_old", projects: [{ projectRoot: "/srv/x", label: "x" }] }] } }));
  await page.route("**/api/bots", async (route) => {
    if (route.request().method() === "PATCH") grants = route.request().postDataJSON().bot.grants;
    return route.fulfill({ json: { bots: [{ ...bot, grants, works }] } });
  });
  await page.route("**/api/bots/chats?*", (route) => route.fulfill({ json: { chats: [] } }));
  await page.goto("/");
  await openRail(page, isMobile);
  await rail(page, isMobile).getByRole("region", { name: "Bots" }).getByRole("button", { name: new RegExp(`^${name}\\.`) }).click();
  const panel = page.getByRole("region", { name: `${name} panel` });
  await expect(panel.getByRole("group", { name: "Queued" })).toContainText("lab/shop · waits for lab");
  await expect(panel.getByRole("group", { name: "Today" })).toContainText("lab is offline");
  await expect(panel.getByRole("button", { name: "Open Check the shop" })).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath("bot-far.png") });
  await panel.getByRole("button", { name: `Settings of ${name}` }).click();
  const settings = page.getByRole("main", { name });
  await settings.getByRole("button", { name: /^Projects/ }).click();
  const add = settings.getByLabel("Add project", { exact: true });
  await expect(add.locator("optgroup")).toHaveCount(3);
  await expect(add.locator('optgroup[label="old (needs an update)"]')).toHaveCount(1);
  await add.selectOption({ label: "shop" });
  await expect(settings.getByLabel("Access to lab/shop")).toBeVisible();
  expect(grants).toEqual([{ machine: lab, projectRoot: "/srv/shop", label: "shop", access: "write", worktree: true }]);
  await expect(add.locator('optgroup[label="lab"]')).toHaveCount(0);
  await removeBot(page, bot.id);
});

test("a Bot on Claude opens its chats there and starts new ones with its model", async ({ page, isMobile }, testInfo) => {
  test.setTimeout(90_000);
  const name = `Claude lead ${Date.now()}-${testInfo.workerIndex}`, id = "0a0b0c0d-1111-4222-8333-444455556666";
  const bot = await makeBot(page, { name, agent: { engine: "claude", model: { provider: "", modelId: "opus" }, effort: "" } });
  // Paused, so that its state shows above the message box.
  await page.request.patch("/api/bots", { data: { action: "pause", id: bot.id } });
  let archived: object[] = [], renamed: unknown;
  await page.route(`**/api/claude/sessions/${id}/rename`, (route) => { renamed = route.request().postDataJSON(); chats[0].title = "Callback"; return route.fulfill({ json: { session: {} } }); });
  let chats = [{ engine: "claude", id, title: "Is the callback idempotent?", updatedAt: "2026-02-01T00:00:00.000Z", state: "idle" }];
  await page.route("**/api/bots/chats?*", (route) => route.fulfill({ json: { chats: route.request().url().includes("archived=1") ? archived : chats } }));
  await page.route(`**/api/claude/sessions/${id}/archive`, (route) => { archived = chats; chats = []; return route.fulfill({ json: { session: {} } }); });
  await page.route(`**/api/claude/sessions/${id}/unarchive`, (route) => { chats = archived as typeof chats; archived = []; return route.fulfill({ json: { session: {} } }); });
  await page.route(`**/api/claude/chat/${id}?*`, (route) => route.fulfill({ json: { session: { sessionId: id, name: "Is the callback idempotent?", cwd: bot.workspace, created: true }, history: [{ type: "user", uuid: "u1", message: { role: "user", content: "Is the callback idempotent?" } }, { type: "assistant", uuid: "a1", message: { id: "m", role: "assistant", content: [{ type: "text", text: "Not yet." }] } }], nextCursor: null, runtime: null, terminal: null } }));
  await fakeCodexStreams(page);
  await page.route(`**/api/claude/sessions/${id}/delete`, (route) => { chats = []; return route.fulfill({ json: { success: true } }); });
  await page.goto("/");
  await openRail(page, isMobile);
  await rail(page, isMobile).getByRole("region", { name: "Bots" }).getByRole("button", { name: new RegExp(`^${name}\\.`) }).click();
  await expect(page.getByText("Not yet.")).toBeVisible({ timeout: 20_000 });
  await level(page.getByRole("region", { name: `${name} state` }), page.locator(".composer-box:visible"));
  await page.screenshot({ path: testInfo.outputPath("bot-claude.png") });
  const column = page.locator(".sidebar-container"), openColumn = async () => { if (isMobile) await page.getByRole("button", { name: "Show sidebar" }).click(); };
  await openColumn();
  const chatRow = column.locator(`[data-chat="${id}"]`);
  await expect(chatRow).toHaveAttribute("aria-current", "true");
  await column.screenshot({ path: testInfo.outputPath("bot-sidebar.png") });
  const trigger = column.getByRole("button", { name: "Manage Is the callback idempotent?" });
  const splitItem = page.getByRole("menuitem", { name: "Split topic", exact: true });
  if (isMobile) await trigger.click();
  else await trigger.press("Enter");
  const hint = isMobile ? splitItem.locator(".agent-action-hint") : page.locator(".control-hint");
  await expect(hint).toContainText("Start a separate chat");
  await expect(hint).toBeInViewport();
  await splitItem.click();
  const split = page.getByRole("dialog", { name: "Split topic" });
  await expect(split.getByLabel("Topic title")).toBeFocused();
  await expect(split).toContainText("Is the callback idempotent?");
  await page.keyboard.press("Escape");
  await expect(split).toHaveCount(0);
  // The line that names the chat finds it in the list, also when the list is hidden.
  if (isMobile) await page.locator(".sidebar-overlay-backdrop").click({ position: { x: page.viewportSize()!.width - 8, y: 300 } });
  else await page.getByRole("button", { name: "Hide sidebar", exact: true }).click();
  await page.getByRole("button", { name: "Locate current session in list" }).click();
  await expect(chatRow).toBeFocused();
  await column.getByRole("button", { name: "New chat" }).click();
  await expect(page.getByText("Claude Chat · New chat")).toBeVisible();
  await expect(page.locator(".agent-chat .composer:visible").getByRole("button", { name: /Opus/ })).toBeVisible();
  await openColumn();
  // Reopening an existing chat uses the same session action as a project.
  const search = column.getByRole("searchbox", { name: "Search Bot sessions" });
  await search.fill("no such title");
  await expect(chatRow).toHaveCount(0);
  await search.fill("CALLBACK");
  await chatRow.getByTitle("Is the callback idempotent?", { exact: true }).click();
  await expect(page.getByText("Not yet.")).toBeVisible();
  await openColumn();
  await expect(chatRow).toHaveAttribute("aria-current", "true");
  await search.clear();
  // Put away, found again, and brought back.
  const manage = (action: string) => chatAction(page, "Is the callback idempotent?", action, column);
  await manage("Rename");
  await column.getByLabel("New name of Is the callback idempotent?").fill("Callback");
  await column.getByLabel("New name of Is the callback idempotent?").press("Enter");
  await expect(chatRow).toContainText("Callback");
  chats[0].title = "Is the callback idempotent?";
  expect(renamed).toEqual({ cwd: bot.workspace, name: "Callback" });
  await column.getByRole("button", { name: "Archived", exact: true }).click();
  await column.getByRole("button", { name: "Active", exact: true }).click();
  await manage("Archive");
  await expect(column).toContainText("No chats yet");
  await column.getByRole("button", { name: "Archived", exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath("bot-archived.png") });
  await manage("Restore");
  await expect(column).toContainText("Nothing archived.");
  await column.getByRole("button", { name: "Active", exact: true }).click();
  await deleteChat(page, "Is the callback idempotent?", column);
  await expect(column).toContainText("No chats yet");
  await removeBot(page, bot.id);
});

test("Bots are put in order by dragging them, or from their settings", async ({ page, isMobile }, testInfo) => {
  test.setTimeout(90_000);
  const tag = `${Date.now()}-${testInfo.workerIndex}`, made = [await makeBot(page, { name: `A ${tag}` }), await makeBot(page, { name: `B ${tag}` }), await makeBot(page, { name: `C ${tag}` })];
  const order = async () => (await (await page.request.get("/api/bots")).json()).bots.map((bot: BotView) => bot.name).filter((name: string) => name.endsWith(tag)).map((name: string) => name[0]).join("");
  expect(await order()).toBe("ABC");
  await page.goto("/");
  const section = rail(page, isMobile).getByRole("region", { name: "Bots" }), row = (letter: string) => section.locator(".project-rail-tab").filter({ hasText: `${letter} ${tag}` });
  if (!isMobile) {
    // Bots of other tests come and go while this drags.
    const drag = (from: string, to: string, bottom: boolean, expected: string) => expect(async () => {
      if (await order() === expected) return;
      await row(from).dragTo(row(to), { targetPosition: { x: 40, y: bottom ? (await row(to).boundingBox())!.height - 4 : 4 } });
      await expect.poll(order, { timeout: 1500 }).toBe(expected);
    }).toPass({ timeout: 20_000 });
    await drag("C", "A", false, "CAB");
    await drag("C", "B", true, "ABC");
  }
  await openRail(page, isMobile);
  await row("B").getByRole("button", { name: `Settings of B ${tag}` }).click();
  const settings = page.getByRole("main", { name: `B ${tag} settings` });
  // Whoever is before it, also a Bot of another test.
  const all = async (): Promise<string[]> => (await (await page.request.get("/api/bots")).json()).bots.map((bot: BotView) => bot.id);
  const before = await all(), above = before[before.indexOf(made[1].id) - 1];
  await settings.getByRole("button", { name: "Move up" }).click();
  await expect.poll(async () => { const now = await all(); return !now.includes(above) || now.indexOf(made[1].id) < now.indexOf(above); }).toBe(true);
  for (const bot of made) await removeBot(page, bot.id);
});

test("@handle in any chat hands a job to a Bot, and its result comes back there", async ({ page }, testInfo) => {
  const tag = `${Date.now()}-${testInfo.workerIndex}`, handle = `mall-${tag}`;
  const bot = await makeBot(page, { name: `Mall ${tag}`, handle });
  const handoffs: object[] = [], sent: { action: string; text?: string; from?: { cwd: string; engine: string } }[] = [];
  await page.route("**/api/bots", async (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      sent.push(body);
      if (body.action === "handoff") handoffs.push({ id: "h-1", botId: bot.id, from: body.from, text: body.text, chatId: null, engine: "pi", status: "done", result: "Both **fields** are there.", createdAt: 1, endedAt: 2 });
      if (body.action === "dismiss-handoff") handoffs.length = 0;
    }
    return route.fulfill({ json: { ...(route.request().method() === "PATCH" && { id: "h-1" }), bots: [{ ...bot, handoffs }] } });
  });
  await page.addInitScript(() => localStorage.setItem("pi-web:project-workspaces:v1", JSON.stringify({ activeId: "/tmp", workspaces: [{ id: "/tmp", projectRoot: "/tmp", cwd: "/tmp", label: "Shared tmp", sessionId: null, lastActive: 1 }] })));
  const prompts: string[] = [];
  await page.route("**/api/agent/new", (route) => { prompts.push(route.request().postData() ?? ""); return route.fulfill({ status: 500, json: { error: "No prompt belongs here" } }); });
  await page.goto("/");
  const input = page.getByRole("textbox", { name: /^Message…/ });
  await input.fill("@mall");
  await expect(page.getByRole("listbox", { name: "Bots and files" }).getByRole("option", { name: new RegExp(`Mall ${tag}`) })).toHaveAttribute("aria-selected", "true");
  await input.press("Enter");
  await expect(input).toHaveValue(`@${handle} `);
  await expect(page.getByText(`Goes to Mall ${tag}, not to this chat.`)).toBeVisible();
  await input.press("Enter");
  await expect(page.locator(".bot-mention-note.is-error")).toContainText("Write what");
  await input.fill(`@${handle} check both fields`);
  await page.screenshot({ path: testInfo.outputPath("bot-mention.png") });
  await input.press("Enter");
  await expect(input).toHaveValue("");
  const card = page.getByRole("region", { name: `Handed to Mall ${tag}` });
  await expect(card).toContainText("Handed back");
  await card.getByRole("button", { name: /check both fields/ }).click();
  await expect(card.getByText("fields", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("bot-handed.png") });
  await card.getByRole("button", { name: "Put in the message box" }).click();
  await expect(input).toHaveValue(/Both \*\*fields\*\* are there/);
  await card.getByRole("button", { name: "Dismiss" }).click();
  await expect(card).toHaveCount(0);
  expect(sent.map(({ action, text, from }) => [action, text, from?.engine])).toEqual([["handoff", "check both fields", "pi"], ["dismiss-handoff", undefined, undefined]]);
  expect(prompts).toEqual([]);
  await removeBot(page, bot.id);
});

test("in the Hub, Bots are apart from the projects of all machines and open in their latest chat", async ({ page, isMobile }, testInfo) => {
  test.skip(isMobile, "One hub; the phone's panel is checked at the end");
  test.setTimeout(150_000);
  const port = Number(process.env.PI_WEB_E2E_PORT ?? "30142") + 395;
  const folder = "/home/me/.tianforge/bots/lead-0a1b2c/workspace";
  const machine = await startMachine({});
  const hub = createHub(port, port + 1, [{ name: "dev1", address: machine.address }], ".next-hub-real/bots", "hub");
  const answer = (path: string, body: unknown) => machine.route(path, (_, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); });
  try {
    const chat = (id: string, name: string, modified: string) => ({ id, cwd: folder, projectRoot: folder, name, path: `${folder}/${id}.jsonl`, messageCount: 2, firstMessage: name, created: "2026-01-01", modified });
    const sessions = [chat("old", "Old chat", "2026-01-01"), chat("latest", "Latest chat", "2026-02-01")];
    machine.setSummary({ projects: [project("/srv/api", "api")], bots: [{ projectRoot: folder, label: "Lead", state: "approval", text: "1 needs you" }] });
    for (const path of ["/api/agent/running/events", "/api/agent/latest/events"]) machine.route(path, (_, res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write(path.includes("running") ? `data: ${JSON.stringify({ type: "bots", revision: "1" })}\n\n` : ": connected\n\n"); });
    const change = work("w-0a1b2c3d", "Add the refund field", {
      botId: "lead-0a1b2c", status: "done", endedAt: Date.now(), change: { files: 1, added: 1, removed: 0 },
      worktree: { path: "/tmp/wt", branch: "bot/refunds", base: "main", baseSha: "a", repoRoot: "/tmp/api" },
    });
    const remote = work("remote", "Run integration checks", {
      botId: "lead-0a1b2c", chatId: "old", engine: "claude", status: "checking", startedAt: null,
      projectLabel: "lab/api", machine: { id: "lab", name: "Lab", offline: true }, dispatched: true,
    });
    const local = work("local", "Review order changes", {
      botId: "lead-0a1b2c", chatId: "latest", engine: "codex", worker: "Review", startedAt: Date.now() - 30 * 60_000, quietSince: Date.now() - 27 * 60_000,
    });
    answer("/api/bots", { version: "verified", change: {files:1,added:1,removed:0}, bots: [{ id: "lead-0a1b2c", name: "Lead", workspace: folder, description: "", paused: false, handle: "lead", avatar: { text: "", color: "#3b82f6" }, agent: { engine: "pi", model: null, effort: "" }, notify: { waiting: true, done: true }, workers: [], grants: [], works: [change, remote, local], memories: [], schedules: [], limits: {} }] });
    answer("/api/bots/chats", { chats: sessions.map(({ id, name, modified }) => ({ engine: "pi", id, title: name, updatedAt: modified, state: "idle" })).reverse() });
    answer("/api/projects", { id: "catalog", revision: 1, projects: [{ projectRoot: "/srv/api", label: "api" }] });
    answer("/api/project-groups", { groups: [] });
    answer("/api/favorites", { favorites: [] });
    answer("/api/favorites/projects", { projects: [] });
    answer("/api/sessions", { sessions, runningSessionIds: [] });
    answer("/api/sessions/latest", { sessionId: "latest", info: sessions[1], filePath: sessions[1].path, tree: [], leafId: "tip", context: { messages: [
      { role: "user", content: "【Bot 回报】派出去的活有结果了：\n\n## [w-0a1b2c3d] Add the refund field · api · 完成\n它的报告：\nAll done", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "Both sides agree." }], timestamp: 2, stopReason: "stop" }],
      entryIds: ["user", "tip"], model: null, thinkingLevel: "medium" } });
    answer("/api/sessions/latest/state", { running: false });
    answer("/api/agent/latest", { success: true, data: [] });
    answer("/api/models", { modelList: [], models: {} });
    for (const kind of ["codex", "claude"]) answer(`/api/${kind}/sessions`, { sessions: [] });
    machine.route("/api/cwd/validate", (req, res) => { let body = ""; req.on("data", (chunk) => { body += chunk; }).on("end", () => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ success: true, cwd: JSON.parse(body).cwd })); }); });
    await hub.start();
    await hub.signIn(page.request);
    await page.goto(`${hub.url}/hub`);

    const rail = page.getByRole("navigation", { name: "Project workspaces" });
    const row = rail.getByRole("region", { name: "Bots" }).getByRole("button", { name: "dev1 · Lead. 1 needs you" });
    await expect(row).toBeVisible({ timeout: 60_000 });
    await expect(rail.getByText("api", { exact: true })).toBeVisible();
    await expect(rail.getByText("Lead", { exact: true })).toHaveCount(1);
    await row.click();
    await expect(row).toHaveAttribute("aria-current", "page");
    const report = page.locator(".bot-message");
    await expect(report).toContainText("Results", { timeout: 30_000 });
    await expect(report).toContainText("Add the refund field · api · 完成");
    await expect(report.getByText("All done")).toBeHidden();
    await expect(page.locator(".bot-chats-who")).toContainText("Lead");
    const running = page.locator(".bot-progress").getByRole("listitem");
    await expect(running).toHaveCount(2);
    await expect(running.first()).toContainText("Review order changes");
    await expect(running.first()).not.toContainText("Other chat");
    await expect(running.first().locator("small")).toHaveText("No updates");
    for (const list of [page.locator(".bot-progress"), page.locator(".bot-side")]) {
      await expect(list.locator('.bot-task-line > span[title^="Running · No updates since"]')).toHaveAttribute("style", /var\(--status-running\)/);
      await expect(list.locator('.bot-task-line > span[title="Lab is offline"]')).toHaveAttribute("style", /var\(--status-offline\)/);
      await expect(list.locator('span[style*="--status-approval"]')).toHaveCount(0);
    }
    await expect(running.last()).toContainText("Other chat · Lab is offline");
    await expect(running.last().locator("small")).toHaveAttribute("title", /Other chat · lab\/api · Lab is offline/);
    await expect(running.last().getByRole("timer")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("hub-bots.png") });
    const merge = page.getByRole("button", { name: "Merge Add the refund field", exact: true });
    // Inspect the actual modal. The shared test helper also emulates page dialog events.
    page.once("dialog", () => {});
    await merge.click();
    const confirmation = page.getByRole("alertdialog", { name: "Squash merge into main?" });
    await expect(confirmation).toContainText("Add the refund field");
    await expect(confirmation).toContainText("api · bot/refunds → main");
    await expect(confirmation).toContainText("1 file +1 −0");
    await expect(confirmation).not.toContainText("No automated check results recorded");
    await expect(confirmation).toContainText("No push.");
    await expect(confirmation.getByRole("button", { name: "Squash and merge", exact: true })).toBeVisible();
    await confirmation.getByRole("button", { name: "Cancel" }).click();
    await expect(confirmation).toBeHidden();
    await expect(merge).toBeEnabled();
    await page.locator(".bot-chats").getByRole("button", { name: "Manage Old chat" }).click();
    const delegateItem = page.getByRole("menuitem", { name: "Delegate to a Bot", exact: true });
    await delegateItem.hover();
    await expect(page.locator(".control-hint")).toContainText("return the result here");
    await expect(page.locator(".control-hint")).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath("bot-delegation-hint.png") });
    await delegateItem.click();
    const delegate = page.getByRole("dialog", { name: "Delegate to a Bot" });
    await expect(delegate).toContainText("Old chat");
    await expect(delegate.getByLabel("Send to")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(delegate).toHaveCount(0);
    await report.locator("summary").click();
    await expect(report.getByText("All done")).toBeVisible();

    await page.setViewportSize({ width: 390, height: 812 });
    await page.getByRole("button", { name: "Switch project", exact: true }).click();
    const home = page.getByRole("region", { name: "Home", exact: true }), panel = page.getByRole("dialog", { name: "Projects and machines" });
    await expect(home.getByRole("heading", { level: 1 })).toHaveText(/1 needs you/);
    await expect(page.getByRole("navigation", { name: "Mobile navigation" }).getByLabel("1 waiting for you")).toBeVisible();
    await expect(home.getByRole("region", { name: "Waiting for you" }).getByRole("button")).toHaveText(/Lead.*1 needs you/);
    const sections = home.getByRole("navigation", { name: "Home sections" });
    // A Bot is out on the left like a person, with what waits for the user.
    const lead = sections.getByRole("button", { name: "Lead. 1 needs you" });
    await expect(lead).toHaveAttribute("aria-current", "page");
    await expect(lead).toContainText("1");
    await lead.click();
    await expect(home.getByRole("heading", { level: 1 })).toContainText("Lead");
    await page.screenshot({ path: testInfo.outputPath("phone-home.png") });
    await sections.getByRole("button", { name: /^Projects/ }).click();
    await expect(home.locator(".hub-home-body")).not.toContainText("Lead");
    await home.getByRole("button", { name: "Machines and more" }).click();
    await expect(panel.getByRole("list", { name: "Bots" }).getByRole("button", { name: "dev1 · Lead. 1 needs you" })).toHaveAttribute("aria-current", "page");
    await expect(panel.getByRole("list", { name: "Projects" })).not.toContainText("Lead");
    await page.screenshot({ path: testInfo.outputPath("hub-bots-phone.png") });
  } finally {
    await hub.stop();
    await machine.close();
  }
});

test("without a Bot the rail and Settings lead to the first one, and Settings list those there are", async ({ page, isMobile }, testInfo) => {
  let bots: object[] = [];
  await page.route("**/api/bots", (route) => route.request().method() === "GET" ? route.fulfill({ json: { bots } }) : route.continue());
  await page.goto("/");
  await openRail(page, isMobile);
  await page.screenshot({ path: testInfo.outputPath("none.png") });
  await rail(page, isMobile).getByRole("region", { name: "Bots" }).getByRole("button", { name: "New Bot" }).click();
  const fresh = page.getByRole("main", { name: "New Bot" });
  await expect(fresh).toBeVisible();

  bots = [{ id: "keeper", name: "Keeper", handle: "keeper", description: "Looks after the shop", avatar: { text: "", color: "#c2410c" }, workspace: "/nowhere/bots/keeper/workspace", agent: { engine: "pi", effort: "" }, workers: [], grants: [], schedules: [], works: [], notify: { waiting: true, done: true }, limits: {}, approvals: "ask", paused: false }];
  await page.goto("/");
  if (isMobile) {
    await page.getByRole("button", { name: "Show sidebar" }).click();
    await page.getByRole("button", { name: "TianForge app menu" }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
  } else await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Bots" }).click();
  await expect(settings.getByRole("button", { name: /Keeper/ })).toContainText("Looks after the shop");
  await page.screenshot({ path: testInfo.outputPath("settings.png") });
  await settings.getByRole("button", { name: /New Bot/ }).click();
  await expect(settings).toHaveCount(0);
  await expect(fresh).toBeVisible();
});

test.describe("Bot chat language", () => {
  test.use({ locale: "zh-CN" });
  test("Bot hints and dialogs match the interface unless the user selects another language", async ({ page, isMobile }, testInfo) => {
    test.skip(isMobile, "Touch descriptions are checked in the Claude test");
    const reviewer = await makeBot(page,{name:"Reviewer",handle:"reviewer"});
    const bot = await makeBot(page, { name: "Atlas " + Date.now() });
    try {
      const chat = { id: "topic-test", engine: "pi", title: "部署探索", updatedAt: "2026-01-01", state: "idle" };
      await page.route("**/api/bots/chats?*", r => r.fulfill({ json: { chats: [chat] } }));
      await page.goto("/");
      const sidebar = page.locator(".bot-chats");
      const openBot = async () => {
        if (!await sidebar.isVisible()) await rail(page, false).getByRole("region", { name: "Bots" }).getByRole("button", { name: new RegExp("^" + bot.name + "\\.") }).click();
        await expect(sidebar.getByText(chat.title, { exact: true })).toBeVisible();
      };
      const setLanguage = async (lang: string) => {
        await page.getByRole("button", { name: "Settings", exact: true }).click();
        const settings = page.getByRole("dialog", { name: "Settings" });
        await settings.getByRole("combobox", { name: /Bot language|Bot 语言|Bot の言語/ }).selectOption(lang);
        await settings.getByRole("button", { name: "Close settings" }).click();
      };
      const expectEnglish = async () => {
        await expect(sidebar.getByPlaceholder("Search sessions")).toBeVisible();
        await expect(sidebar.getByRole("button", { name: "Active", exact: true })).toBeVisible();
        await expect(sidebar.getByRole("button", { name: "Archived", exact: true })).toBeVisible();
      };
      await openBot();
      await expectEnglish();
      await setLanguage("browser");
      await expect(sidebar.getByPlaceholder("搜索会话")).toBeVisible();
      await sidebar.getByRole("button", { name: "管理会话 部署探索" }).click();
      const delegate = page.getByRole("menuitem", { name: "委派给其他 Bot" });
      await delegate.hover();
      await expect(page.locator(".control-hint")).toContainText("结果回到这段对话");
      await delegate.click();
      const dialog = page.getByRole("dialog", { name: "委派给其他 Bot" });
      await expect(dialog.getByLabel("任务")).toBeVisible();
      await dialog.getByLabel("发送给").fill("@reviewer");
      await dialog.getByLabel("任务").fill("Review sample");
      // Keep the test harness from auto-dismissing the localized buttons.
      page.once("dialog", () => {});
      await dialog.getByRole("button", { name: "检查并发送" }).click();
      const confirm = page.getByRole("alertdialog");
      await expect(confirm).toContainText("只将以下文字发送给 @reviewer 吗？");
      await confirm.getByRole("button", { name: "取消" }).click();
      await dialog.getByLabel("关闭委派窗口").click();
      await setLanguage("ja");
      await expect(sidebar.getByText("アーカイブ済み")).toBeVisible();
      await page.reload();
      await openBot();
      await sidebar.getByRole("button", { name: "管理 部署探索" }).click();
      const split = page.getByRole("menuitem", { name: "トピックを分ける" });
      await split.hover();
      await expect(page.locator(".control-hint")).toContainText("下書きにも保存");
      await page.screenshot({ path: testInfo.outputPath("bot-ja.png") });
      await split.click();
      await expect(page.getByRole("dialog", { name: "トピックを分ける" }).getByLabel("トピック名")).toBeFocused();
      await page.keyboard.press("Escape");
      await setLanguage("auto");
      await expectEnglish();
    } finally { await removeBot(page, bot.id); await removeBot(page,reviewer.id); }
  });
});

test("a draft leaves another chat's actions in the Bot inbox, with localized approval and failure acknowledgement", async ({ page, isMobile }, info) => {
  const name = "Inbox " + info.workerIndex;
  const interruptedRequests = [{id:"old-request",chatId:"older",engine:"pi",createdAt:5,kind:"tool",subject:"fetch_prices"}];
  const bot = await makeBot(page, { name });
  const title = "Review prices";
  const run = work("failure", title, { status:"failed", endedAt:42, error:"Cannot connect" });
  const question = { id:"q1", engine:"pi", chatId:"older", question:"Delivery", options:["yes","no"], detail:"Review it",
    approval:{ kind:"delegate", name:"Reviewer" }, createdAt:10 };
  try {
    await page.route("**/api/bots", route => {
      if (route.request().method() === "PATCH") {
        const body=route.request().postDataJSON();
        if (body.action === "dismiss-interrupted-request") {
          expect(body).toEqual({id:bot.id, action:"dismiss-interrupted-request", questionId:"old-request"});
          interruptedRequests.length = 0;
        } else {
          expect(body).toEqual({ id:bot.id, action:"read-failure", workId:run.id, endedAt:42 });
          Object.assign(run, { seenFailureAt:42 });
        }
      }
      return route.fulfill({json:{bots:[{...bot, works:[run],questions:[question],interruptedRequests}]}});
    });
    await page.route("**/api/bots/chats?*", route => route.fulfill({json:{chats:[]}}));
    const source = { id: question.chatId, cwd: bot.workspace, projectRoot: bot.workspace, path: bot.workspace + "/older.jsonl",
      firstMessage: "Please check the prices", created: "2026-02-01", modified: "2026-02-01", messageCount: 1 };
    await page.route("**/api/sessions", route => route.fulfill({ json: { sessions: [source], runningSessionIds: [] } }));
    await page.route("**/api/sessions/older?*", route => route.fulfill({ json: { sessionId: source.id, filePath: source.path, info: source, tree: [], leafId: "a",
      context: { messages: [{ role: "user", content: source.firstMessage, timestamp: 1 }], entryIds: ["a"], thinkingLevel: "medium", model: null } } }));
    await page.route("**/api/sessions/older/state", route => route.fulfill({ json: { running: false } }));
    await page.route("**/api/agent/older", route => route.fulfill({ json: { running: false, success: true, data: [] } }));
    await page.goto("/");
    await openRail(page, isMobile);
    await rail(page, isMobile).getByRole("region", { name: "Bots" }).getByRole("button", { name: new RegExp("^" + name) }).click();
    const strip = page.getByRole("region", { name: name + " state" });
    await expect(strip).toBeAttached();
    await expect(strip.locator(".bot-progress,.bot-question")).toHaveCount(0);
    await page.getByRole("button", {name:"Workspace activity",exact:true}).first().click();
    const inbox = page.locator(".bot-inbox");
    await expect(inbox).toContainText("Delegate this task to Reviewer?");
    await expect(inbox).toContainText("Tool approval interrupted · fetch_prices");
    await expect(strip).not.toContainText("fetch_prices");
    await expect(inbox).toContainText(title);
    await page.evaluate(() => {
      localStorage.setItem("pi-web:ui-language", "zh");
      window.dispatchEvent(new Event("storage"));
    });
    await expect(inbox).toContainText("将任务委派给 Reviewer 吗？");
    await expect(inbox).toContainText("未读失败");
    expect(await fits(inbox)).toBe(true);
    await page.screenshot({ path: info.outputPath("bot-inbox.png") });
    await inbox.getByRole("button", {name:/标为已读.*Review prices/}).click();
    await expect(inbox).not.toContainText(title);
    await expect(inbox).toContainText("Reviewer");
    await inbox.getByRole("button", { name: /Reviewer/ }).click();
    await expect(inbox).toBeHidden();
    await expect(page.locator(".bot-question").filter({ hasText: "将任务委派给 Reviewer 吗？" })).toBeVisible();
    const notice = page.getByRole("region", {name:name + " 的状态"}).getByRole("status").filter({hasText:"工具授权中断"});
    await notice.locator("summary").click();
    await expect(notice).toContainText("服务重启");
    await notice.getByRole("button",{name:"标为已读"}).click();
    await expect(notice).toBeHidden();
  } finally { await removeBot(page, bot.id); }
});

test("Japanese workbench groups and pins a Bot, pauses and resumes a task without a native prompt", async ({page,isMobile},info)=>{
  const bot=await makeBot(page,{name:"Orchard "+info.workerIndex});
  const run=work("worker","Check prices",{startedAt:Date.now()-15000,sessionId:"w-active"});
  const props:Record<string,unknown>={};
  try{
    await page.addInitScript(()=>localStorage.setItem("pi-web:ui-language","ja"));
    await page.route("**/api/bots",route=>{
      if(route.request().method()==="PATCH"){
        const body=route.request().postDataJSON();
        if(body.action==="update")Object.assign(props,body.bot);
        else if(body.action==="pause-work")Object.assign(run,{pausedAt:100,status:"queued"});
        else if(body.action==="resume-work")Object.assign(run,{pausedAt:undefined,status:"running"});
        else if(body.action==="switch-work" && body.confirm && body.engine==="codex")
          Object.assign(run,{pausedAt:undefined,status:"running",engine:"codex",sessionId:"new",previousSessions:[{id:"w-active",engine:"pi"}]});
        else throw Error(body.action);
      }
      return route.fulfill({json:{bots:[{...bot,...props,works:[run]}]}});
    });
    await page.route("**/api/bots/chats?*",route=>route.fulfill({json:{chats:[]}}));
    await page.goto("/");
    await openRail(page,isMobile);
    await rail(page,isMobile).getByRole("region",{name:"Bots"}).getByRole("button",{name:/^Orchard \d+\./}).click();
    const panel=page.locator(".bot-side");
    if(isMobile)await page.locator(".bot-running-tasks").click();
    await panel.getByRole("tab",{name:"ワークベンチ"}).click();
    const desk=panel.locator(".bot-desk");
    await desk.getByLabel("Bot グループ").fill("Payments");
    await desk.getByRole("button",{name:"保存",exact:true}).click();
    await expect.poll(()=>props.group).toBe("Payments");
    await desk.getByRole("button",{name:"固定する"}).click();
    await expect(desk.getByRole("button",{name:"固定解除"})).toBeVisible();
    expect(await fits(desk)).toBe(true);
    await panel.screenshot({path:info.outputPath("ja-desk.png")});
    await panel.getByRole("tab").first().click();
    page.once("dialog", () => {});
    await panel.getByRole("button",{name:"タスクを一時停止",exact:true}).click();
    const dialog=page.getByRole("alertdialog");
    await expect(dialog).toContainText("Check prices");
    await dialog.getByRole("button").last().click();
    await panel.getByRole("button",{name:"再開",exact:true}).click();
    const pause=panel.getByRole("button",{name:"タスクを一時停止",exact:true});
    await expect(pause).toBeVisible();
    page.once("dialog", () => {});
    await pause.click();
    await dialog.getByRole("button").last().click();
    page.once("dialog", () => {});
    await panel.getByLabel("エンジンを変更").selectOption("codex");
    await expect(dialog).toContainText("Codex で「Check prices」");
    await dialog.getByRole("button").last().click();
    await expect(panel.getByRole("button",{name:/以前のセッション/})).toBeVisible();
    expect(await fits(panel.locator(".bot-side-body"))).toBe(true);
    await panel.getByRole("button",{name:/の設定$/}).click();
    const settings=page.locator(".bot-page");
    await expect(settings.getByLabel("名前",{exact:true})).toHaveValue(bot.name);
    await expect(settings).toContainText("Bot の名前と担当");
    await expect(settings.locator(".bot-folder .copy-text-button")).toHaveText("コピー");
    expect(await fits(settings.locator(".bot-page-scroll"))).toBe(true);
    await settings.screenshot({path:info.outputPath("ja-bot-settings.png")});
  }finally{await removeBot(page,bot.id);}
});
