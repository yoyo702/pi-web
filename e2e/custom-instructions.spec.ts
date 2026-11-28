import { expect, test, type Page } from "./support/test";
import { mockRunningSession, session } from "./support/mock-running-session";
import type { InstructionEngine, InstructionsSnapshot } from "../lib/instruction-types";

function snapshot(engine: InstructionEngine = "pi"): InstructionsSnapshot {
  const name = engine === "claude" ? "CLAUDE.md" : "AGENTS.md";
  const globalPath = `/tmp/agent/${engine}/${name}`;
  const projectPath = `${session.cwd}/${name}`;
  return {
    engine, cwd: session.cwd,
    documents: {
      global: { path: globalPath, targetPath: globalPath, exists: true, content: "Original global rules", version: "global-v1" },
      project: { path: projectPath, targetPath: projectPath, exists: true, content: "Original project rules", version: "project-v1" },
    },
    sources: [{ path: globalPath, scope: "global", kind: "instructions" }, { path: projectPath, scope: "project", kind: "instructions" }],
  };
}

async function openEditor(page: Page, isMobile = false) {
  const running = await mockRunningSession(page, undefined, { busy: false });
  if (isMobile) {
    await page.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Agents", exact: true }).click();
    await page.getByRole("button", { name: "TianForge app menu" }).click();
    await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  } else {
    await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  }
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: "Custom instructions", exact: true }).click();
  return { settings, ...running };
}

test("custom instructions keep both scope drafts and save native files without stopping agents", async ({ page, isMobile }) => {
  let server = snapshot();
  const puts: Array<Record<string, unknown>> = [];
  await page.route("**/api/instructions*", async (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON();
      puts.push(body);
      const scope = body.scope as "global" | "project";
      server = { ...server, documents: { ...server.documents, [scope]: { ...server.documents[scope], content: body.content, version: `${scope}-v2` } } };
      return route.fulfill({ json: { snapshot: server, backupPath: `${server.documents[scope]!.path}.backup` } });
    }
    return route.fulfill({ json: server });
  });
  const { settings, agentPosts } = await openEditor(page, isMobile);
  const global = settings.getByRole("textbox", { name: "Global custom instructions" });
  await expect(global).toHaveValue("Original global rules");
  await global.fill("默认使用中文回复");
  await settings.getByRole("button", { name: "Current project", exact: true }).click();
  await settings.getByRole("textbox", { name: "Project custom instructions" }).fill("Run npm test before finishing");
  await settings.getByRole("button", { name: "Save instructions", exact: true }).click();
  await expect(settings.getByRole("status")).toContainText("Backup:");
  expect(puts[0]).toMatchObject({ engine: "pi", scope: "project", cwd: session.cwd, version: "project-v1", content: "Run npm test before finishing" });
  await settings.getByRole("button", { name: "Global", exact: true }).click();
  await expect(global).toHaveValue("默认使用中文回复");
  page.once("dialog", (dialog) => dialog.dismiss());
  await settings.getByRole("button", { name: "Close settings", exact: true }).click();
  await expect(settings).toBeVisible();
  await settings.getByRole("button", { name: "Save instructions", exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toMatchObject({ scope: "global", version: "global-v1", content: "默认使用中文回复" });
  expect(agentPosts.filter((post) => post.type === "abort" || post.type === "reload")).toEqual([]);
});

test("load failures disable saving and a conflict retains the instruction draft", async ({ page, isMobile }) => {
  let failLoad = true;
  await page.route("**/api/instructions*", (route) => {
    if (route.request().method() === "PUT") return route.fulfill({ status: 409, json: { error: "Instructions changed on disk. Reload before saving; your draft has been kept." } });
    if (failLoad) return route.fulfill({ status: 500, json: { error: "Cannot read instructions" } });
    return route.fulfill({ json: snapshot() });
  });
  const { settings } = await openEditor(page, isMobile);
  await expect(settings.getByRole("alert")).toContainText("Cannot read instructions");
  await expect(settings.getByRole("button", { name: "Save instructions", exact: true })).toBeDisabled();
  failLoad = false;
  await settings.getByRole("button", { name: "Reload files", exact: true }).click();
  const editor = settings.getByRole("textbox", { name: "Global custom instructions" });
  await expect(editor).toHaveValue("Original global rules");
  await editor.fill("Keep this unsaved draft");
  await settings.getByRole("button", { name: "Save instructions", exact: true }).click();
  await expect(settings.getByRole("alert")).toContainText("changed on disk");
  await expect(editor).toHaveValue("Keep this unsaved draft");
  page.once("dialog", (dialog) => dialog.dismiss());
  await settings.getByRole("combobox", { name: "Instruction agent" }).selectOption("codex");
  await expect(settings.getByRole("combobox", { name: "Instruction agent" })).toHaveValue("pi");
  await expect(editor).toHaveValue("Keep this unsaved draft");
});

test("clearing a Codex override loads the fallback file without leaving an empty dirty draft", async ({ page, isMobile }) => {
  await page.route("**/api/instructions*", (route) => {
    if (route.request().method() === "PUT") {
      expect(route.request().postDataJSON()).toMatchObject({ engine: "codex", scope: "project", content: "" });
      return route.fulfill({ json: { snapshot: snapshot("codex"), backupPath: "/tmp/override.backup" } });
    }
    const engine = new URL(route.request().url()).searchParams.get("engine") as InstructionEngine;
    const loaded = snapshot(engine);
    if (engine === "codex") loaded.documents.project = { ...loaded.documents.project!, path: `${session.cwd}/AGENTS.override.md`, content: "Temporary override" };
    return route.fulfill({ json: loaded });
  });
  const { settings } = await openEditor(page, isMobile);
  await settings.getByRole("combobox", { name: "Instruction agent" }).selectOption("codex");
  await settings.getByRole("button", { name: "Current project", exact: true }).click();
  const editor = settings.getByRole("textbox", { name: "Project custom instructions" });
  await expect(editor).toHaveValue("Temporary override");
  await editor.fill("");
  await settings.getByRole("button", { name: "Save instructions", exact: true }).click();
  await expect(editor).toHaveValue("Original project rules");
  await expect(settings.getByRole("button", { name: "Save instructions", exact: true })).toBeDisabled();
});

test("long instructions keep a readable editor and visible save actions without horizontal overflow", async ({ page, isMobile }, info) => {
  const loaded = snapshot();
  loaded.documents.global.content = Array.from({ length: 70 }, (_, index) => `第 ${index + 1} 条：更新产品功能时同步维护 docs/product/ 下的文档。`).join("\n\n");
  loaded.documents.global.path = `/home/developer/${"long-directory/".repeat(10)}AGENTS.md`;
  loaded.documents.global.targetPath = loaded.documents.global.path;
  loaded.runtime = { state: "loaded", sources: [loaded.documents.global.path] };
  await page.route("**/api/instructions*", (route) => route.fulfill({ json: loaded }));
  const { settings } = await openEditor(page, isMobile);
  const editor = settings.getByRole("textbox", { name: "Global custom instructions" });
  await expect(editor).toHaveValue(loaded.documents.global.content);
  await expect(editor).toHaveCSS("border-top-width", "0px");
  expect((await editor.boundingBox())!.height).toBeGreaterThanOrEqual(220);
  if (isMobile) await expect(editor).toHaveCSS("font-size", "16px");

  const scope = settings.getByRole("group", { name: "Instruction scope" });
  const global = await scope.getByRole("button", { name: "Global", exact: true }).boundingBox();
  const project = await scope.getByRole("button", { name: "Current project", exact: true }).boundingBox();
  expect(project!.x).toBeGreaterThan(global!.x + global!.width);

  const save = settings.getByRole("button", { name: "Save instructions", exact: true });
  const before = await save.boundingBox();
  expect(before!.y + before!.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  expect(await settings.locator("main").evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  const runtimeDetails = settings.getByText("Current Pi session: instruction resources are up to date.", { exact: true });
  await expect(runtimeDetails).toBeHidden();
  await settings.locator("summary").click();
  await runtimeDetails.scrollIntoViewIfNeeded();
  await expect(runtimeDetails).toBeVisible();
  expect((await save.boundingBox())!.y).toBeCloseTo(before!.y, 0);
  await info.attach("custom-instructions-expanded", { body: await settings.screenshot(), contentType: "image/png" });
});
